package server

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strings"

	"github.com/workspace/vm-agent/internal/acp"
	"github.com/workspace/vm-agent/internal/persistence"
)

// handleSendPrompt sends a follow-up prompt to a running agent session.
// Called by the control plane when a user sends a follow-up message in the chat UI.
// The prompt is dispatched asynchronously — the endpoint returns 202 immediately
// and responses flow back through the message reporter.
func (s *Server) handleSendPrompt(w http.ResponseWriter, r *http.Request) {
	workspaceID := r.PathValue("workspaceId")
	sessionID := r.PathValue("sessionId")
	if workspaceID == "" || sessionID == "" {
		writeError(w, http.StatusBadRequest, "workspaceId and sessionId are required")
		return
	}
	if !s.requireNodeManagementAuth(w, r, workspaceID) {
		return
	}

	var body sendPromptRequest
	if !decodePromptRequestBody(w, r, &body) {
		return
	}
	body.Prompt = strings.TrimSpace(body.Prompt)
	body.MessageID = strings.TrimSpace(body.MessageID)
	body.DeliveryID = strings.TrimSpace(body.DeliveryID)
	if body.Prompt == "" {
		writeError(w, http.StatusBadRequest, "prompt is required")
		return
	}
	if body.DeliveryID != "" {
		if body.ProtocolVersion != vmExecutionProtocolVersion {
			writeJSON(w, http.StatusBadRequest, map[string]interface{}{
				"error":             "unsupported_protocol_version",
				"supportedVersions": []int{vmExecutionProtocolVersion},
			})
			return
		}
		if !validExecutionProtocolID(body.DeliveryID, maxDeliveryIDLength) {
			writeError(w, http.StatusBadRequest, "deliveryId has an invalid format")
			return
		}
	}

	// Look up the existing SessionHost for this session.
	hostKey := workspaceID + ":" + sessionID
	s.sessionHostMu.Lock()
	host := s.sessionHosts[hostKey]
	s.sessionHostMu.Unlock()

	if host == nil {
		s.resumeForPrompt(workspaceID, sessionID) // SAM sends the prompt again later
		writeError(w, http.StatusNotFound, "no active agent session found")
		return
	}

	// Legacy callers retain the historical status response. Versioned callers
	// reserve the SessionHost synchronously below so status and invocation cannot
	// race two accepted deliveries.
	status := host.Status()
	if body.DeliveryID == "" && status == acp.HostPrompting {
		writeJSON(w, http.StatusConflict, map[string]interface{}{
			"status":  "busy",
			"message": "Agent is already processing a prompt",
		})
		return
	}
	if body.DeliveryID == "" && status != acp.HostReady {
		writeJSON(w, http.StatusConflict, map[string]interface{}{
			"status":  string(status),
			"message": "Agent is not ready for prompts",
		})
		return
	}

	// Build JSON-RPC params matching what HandlePrompt expects.
	promptParams, _ := json.Marshal(map[string]interface{}{
		"messageId": body.MessageID,
		"prompt": []map[string]string{
			{"type": "text", "text": body.Prompt},
		},
	})
	syntheticReqID, _ := json.Marshal("control-plane-followup")

	s.appendNodeEvent(workspaceID, "info", "agent_session.followup_prompt", "Sending follow-up prompt to agent", map[string]interface{}{
		"sessionId": sessionID,
		"messageId": body.MessageID,
	})

	if body.DeliveryID != "" {
		s.handleVersionedPromptDelivery(w, host, workspaceID, sessionID, body.ProtocolVersion,
			body.DeliveryID, body.MessageID, body.Prompt, body.Housekeeping, syntheticReqID, promptParams)
		return
	}

	// An unversioned caller (a subtask message, an attention answer, an orchestration stop) also takes
	// the 202 as delivered, so the prompt is reserved and its turn put on record before that answer,
	// as on the versioned path. Only the agent's run is left to the goroutine; it blocks until the
	// agent completes. trustedSource=false: a follow-up carries the user's own message text and must
	// not be able to mark itself origin=system.
	accepted, ok, recordErr := host.AcceptPromptRecorded(context.Background(), syntheticReqID, promptParams,
		"control-plane", false, "", nil, func() error {
			if body.Housekeeping {
				return nil
			}
			return s.recordAcceptedTurn(sessionID)
		})
	if recordErr != nil {
		slog.Error("Prompt refused: its turn could not be put on record", "workspace", workspaceID,
			"session", sessionID, "error", recordErr)
		writeJSON(w, http.StatusConflict, map[string]interface{}{
			"status":  "not_ready",
			"reason":  turnNotSavedReason,
			"message": "Agent could not save the turn; send the prompt again",
		})
		return
	}
	if !ok {
		writeJSON(w, http.StatusConflict, map[string]interface{}{
			"status":  "busy",
			"message": "Agent is already processing a prompt",
		})
		return
	}
	if body.Housekeeping {
		accepted.MarkHousekeeping()
	}
	go accepted.Run()

	writeJSON(w, http.StatusAccepted, map[string]interface{}{
		"status":    "prompting",
		"sessionId": sessionID,
	})
}

func promptDeliveryFingerprint(protocolVersion int, messageID, prompt string) string {
	sum := sha256.Sum256([]byte(fmt.Sprintf("%d\x00%s\x00%s", protocolVersion, messageID, prompt)))
	return fmt.Sprintf("%x", sum[:])
}

func agentStartDeliveryFingerprint(
	protocolVersion int,
	messageID string,
	prompt string,
	injectedInstructions string,
	interactions acp.AcpInteractionRuntimeConfig,
) string {
	encodedInteractions, _ := json.Marshal(interactions)
	return promptDeliveryFingerprint(protocolVersion, messageID,
		prompt+"\x00"+injectedInstructions+"\x00"+string(encodedInteractions))
}

type versionedPromptResponse struct {
	Status    string                            `json:"status"`
	SessionID string                            `json:"sessionId"`
	Receipt   persistence.PromptDeliveryReceipt `json:"receipt"`
	// Reason narrows a "not_ready": turnNotSavedReason means no turn is running and the prompt was
	// refused because its turn could not be put on record, so SAM retries later instead of treating
	// the agent as busy (and stopping a turn that does not exist).
	Reason string `json:"reason,omitempty"`
}

// turnNotSavedReason is the Reason of a "not_ready" refusal whose turn could not be put on record.
const turnNotSavedReason = "turn_not_saved"

// writeTurnNotSavedResponse refuses a prompt or start whose turn could not be put on record. The
// receipt is left unclaimed, so the same delivery is taken when SAM sends it again.
func writeTurnNotSavedResponse(w http.ResponseWriter, sessionID string, receipt persistence.PromptDeliveryReceipt) {
	writeJSON(w, http.StatusConflict, versionedPromptResponse{
		Status: "not_ready", SessionID: sessionID, Receipt: receipt, Reason: turnNotSavedReason,
	})
}

func writeVersionedPromptResponse(
	w http.ResponseWriter,
	statusCode int,
	status, sessionID string,
	receipt persistence.PromptDeliveryReceipt,
) {
	writeJSON(w, statusCode, versionedPromptResponse{
		Status: status, SessionID: sessionID, Receipt: receipt,
	})
}

func (s *Server) handleVersionedPromptDelivery(
	w http.ResponseWriter,
	host *acp.SessionHost,
	workspaceID, sessionID string,
	protocolVersion int,
	deliveryID, messageID, prompt string,
	housekeeping bool,
	reqID, promptParams json.RawMessage,
) {
	hash := promptDeliveryFingerprint(protocolVersion, messageID, prompt)
	receipt, _, conflict, err := s.store.AcceptPromptDelivery(workspaceID, sessionID,
		deliveryID, protocolVersion, hash)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to persist prompt receipt")
		return
	}
	if conflict {
		writeVersionedPromptResponse(w, http.StatusConflict, "conflict", sessionID, receipt)
		return
	}
	if receipt.State != persistence.PromptReceiptAccepted {
		receipt, err = s.store.GetPromptDelivery(workspaceID, sessionID, deliveryID, s.executionRuntimeID)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "failed to reconcile prompt receipt")
			return
		}
		writeVersionedPromptResponse(w, http.StatusOK, "duplicate", sessionID, receipt)
		return
	}

	observer := s.promptReceiptObserver(workspaceID, sessionID, deliveryID)
	// The turn goes on record before the receipt is claimed, so every positive answer for this
	// delivery comes after it: the 202 below, and a repeat's 200 "duplicate", which needs a claimed
	// receipt. SAM's own housekeeping question is not user work and is not continued after a restart.
	recordTurn := func() error {
		if housekeeping {
			return nil
		}
		return s.recordAcceptedTurn(sessionID)
	}
	accepted, ok, recordErr := host.AcceptPromptRecorded(context.Background(), reqID, promptParams,
		"control-plane", false, deliveryID, observer, recordTurn)
	if recordErr != nil {
		// Unclaimed, the receipt stays open: SAM sends the delivery again and it is taken then.
		slog.Error("Prompt refused: its turn could not be put on record", "workspace", workspaceID,
			"session", sessionID, "deliveryId", deliveryID, "error", recordErr)
		receipt.RuntimeIdentity = s.executionRuntimeID
		writeTurnNotSavedResponse(w, sessionID, receipt)
		return
	}
	if !ok {
		receipt.RuntimeIdentity = s.executionRuntimeID
		writeVersionedPromptResponse(w, http.StatusConflict, "not_ready", sessionID, receipt)
		return
	}
	if housekeeping {
		accepted.MarkHousekeeping()
	}
	receipt, claimed, err := s.store.ClaimPromptDelivery(workspaceID, sessionID,
		deliveryID, s.executionRuntimeID)
	if err != nil || !claimed {
		claimErr := err
		if claimErr == nil {
			claimErr = errors.New("delivery receipt was not claimable")
		}
		accepted.Abort(claimErr)
		writeVersionedPromptResponse(w, http.StatusConflict, "not_ready", sessionID, receipt)
		return
	}

	go accepted.Run()
	writeVersionedPromptResponse(w, http.StatusAccepted, "accepted", sessionID, receipt)
}

func (s *Server) promptReceiptObserver(workspaceID, sessionID, deliveryID string) acp.PromptTerminalObserver {
	return func(stopReason string, promptErr error) {
		errorCode := ""
		if promptErr != nil {
			errorCode = "prompt_terminal_error"
		}
		if err := s.store.CompletePromptDelivery(workspaceID, sessionID, deliveryID,
			s.executionRuntimeID, stopReason, errorCode); err != nil {
			slog.Error("Failed to complete prompt delivery receipt", "workspace", workspaceID,
				"session", sessionID, "deliveryId", deliveryID, "error", err)
		}
	}
}

func (s *Server) handleGetPromptReceipt(w http.ResponseWriter, r *http.Request) {
	workspaceID := r.PathValue("workspaceId")
	sessionID := r.PathValue("sessionId")
	deliveryID := strings.TrimSpace(r.PathValue("deliveryId"))
	if workspaceID == "" || sessionID == "" || !validExecutionProtocolID(deliveryID, maxDeliveryIDLength) {
		writeError(w, http.StatusBadRequest, "workspaceId, sessionId, and deliveryId are required")
		return
	}
	if !s.requireNodeManagementAuth(w, r, workspaceID) {
		return
	}
	receipt, err := s.store.GetPromptDelivery(workspaceID, sessionID, deliveryID, s.executionRuntimeID)
	if errors.Is(err, sql.ErrNoRows) {
		s.writePromptReceiptNotFound(w, deliveryID)
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to read prompt receipt")
		return
	}
	writeJSON(w, http.StatusOK, receipt)
}

func (s *Server) writePromptReceiptNotFound(w http.ResponseWriter, deliveryID string) {
	writeJSON(w, http.StatusNotFound, persistence.PromptDeliveryReceipt{
		DeliveryID: deliveryID, State: "not_found", RuntimeIdentity: s.executionRuntimeID,
	})
}

type acpInteractionAnswerRequest struct {
	ProtocolVersion int                              `json:"protocolVersion"`
	InteractionID   string                           `json:"interactionId"`
	Generation      string                           `json:"generation"`
	RuntimeIdentity string                           `json:"runtimeIdentity"`
	Decision        acp.AcpInteractionAnswerDecision `json:"decision"`
}

type acpInteractionAnswerResponse struct {
	Status          string `json:"status"`
	InteractionID   string `json:"interactionId"`
	Generation      string `json:"generation"`
	RuntimeIdentity string `json:"runtimeIdentity"`
}
