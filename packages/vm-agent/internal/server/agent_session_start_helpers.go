package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strings"

	"github.com/workspace/vm-agent/internal/acp"
	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/persistence"
)

type agentSessionStartRequest struct {
	ProtocolVersion int    `json:"protocolVersion,omitempty"`
	DeliveryID      string `json:"deliveryId,omitempty"`
	MessageID       string `json:"messageId,omitempty"`
	// QueuedPrompt says the initial prompt is the queued prompt delivery DeliveryID itself,
	// handed to this start instead of being sent after it (a wake that starts a fresh agent).
	// Its receipt then carries the fingerprint a prompt submit of that delivery carries, so
	// the control plane's later submit of the same delivery is a duplicate, not a second turn.
	QueuedPrompt     bool                            `json:"queuedPrompt,omitempty"`
	AgentType        string                          `json:"agentType"`
	InitialPrompt    string                          `json:"initialPrompt"`
	McpServers       []acp.McpServerEntry            `json:"mcpServers,omitempty"`
	SettingsResolved bool                            `json:"settingsResolved,omitempty"`
	Model            string                          `json:"model,omitempty"`
	PermissionMode   string                          `json:"permissionMode,omitempty"`
	Effort           string                          `json:"effort,omitempty"`
	OpencodeProvider string                          `json:"opencodeProvider,omitempty"`
	OpencodeBaseURL  string                          `json:"opencodeBaseUrl,omitempty"`
	ProjectID        string                          `json:"projectId,omitempty"`
	TaskID           string                          `json:"taskId,omitempty"`
	TaskMode         string                          `json:"taskMode,omitempty"`
	FreshWorkspace   bool                            `json:"freshWorkspace,omitempty"`
	AcpInteractions  acp.AcpInteractionRuntimeConfig `json:"acpInteractions,omitempty"`
	// InjectedInstructions is SAM-managed model input (e.g. failed-restore guidance).
	// The pending prompt note delivers it once, whichever startup prompt invokes first.
	InjectedInstructions string `json:"injectedInstructions,omitempty"`
}

func decodeAgentSessionStart(w http.ResponseWriter, r *http.Request) (*agentSessionStartRequest, bool) {
	var body agentSessionStartRequest
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return nil, false
	}
	if strings.TrimSpace(body.AgentType) == "" {
		writeError(w, http.StatusBadRequest, "agentType is required")
		return nil, false
	}
	if strings.TrimSpace(body.InitialPrompt) == "" {
		writeError(w, http.StatusBadRequest, "initialPrompt is required")
		return nil, false
	}
	if err := acp.ValidateAcpInteractionRuntimeConfig(body.AcpInteractions); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return nil, false
	}
	body.DeliveryID = strings.TrimSpace(body.DeliveryID)
	body.MessageID = strings.TrimSpace(body.MessageID)
	if body.DeliveryID != "" {
		if body.ProtocolVersion != vmExecutionProtocolVersion {
			writeJSON(w, http.StatusBadRequest, map[string]interface{}{
				"error":             "unsupported_protocol_version",
				"supportedVersions": []int{vmExecutionProtocolVersion},
			})
			return nil, false
		}
		if !validExecutionProtocolID(body.DeliveryID, maxDeliveryIDLength) {
			writeError(w, http.StatusBadRequest, "deliveryId has an invalid format")
			return nil, false
		}
	} else if body.QueuedPrompt {
		writeError(w, http.StatusBadRequest, "queuedPrompt requires deliveryId")
		return nil, false
	}

	return &body, true
}

func logAgentSessionStartOverrides(workspaceID, sessionID string, body *agentSessionStartRequest) {
	if body.Model != "" || body.PermissionMode != "" || body.Effort != "" || body.OpencodeProvider != "" || body.OpencodeBaseURL != "" {
		slog.Info("Profile overrides registered for agent session",
			"workspace", workspaceID, "session", sessionID,
			"model", body.Model, "permissionMode", body.PermissionMode, "effort", body.Effort,
			"opencodeProvider", body.OpencodeProvider,
			"opencodeBaseUrl", body.OpencodeBaseURL)
	}

}

// agentStartReceiptFingerprint is the receipt fingerprint of a versioned start. A start that
// carries a queued prompt delivery records that delivery's own prompt fingerprint
// (promptDeliveryFingerprint), so the delivery reads as already handed to a turn.
func agentStartReceiptFingerprint(body *agentSessionStartRequest) string {
	if body.QueuedPrompt {
		// handleSendPrompt trims the prompt before fingerprinting it.
		return promptDeliveryFingerprint(body.ProtocolVersion, body.MessageID, strings.TrimSpace(body.InitialPrompt))
	}
	return agentStartDeliveryFingerprint(body.ProtocolVersion, body.MessageID,
		body.InitialPrompt, body.InjectedInstructions, body.AcpInteractions)
}

func (s *Server) claimAgentSessionStart(w http.ResponseWriter, host *acp.SessionHost, workspaceID, sessionID string, body *agentSessionStartRequest) (persistence.PromptDeliveryReceipt, bool) {
	hash := agentStartReceiptFingerprint(body)
	receipt, _, conflict, receiptErr := s.store.AcceptPromptDelivery(workspaceID, sessionID,
		body.DeliveryID, body.ProtocolVersion, hash)
	if receiptErr != nil {
		writeError(w, http.StatusInternalServerError, "failed to persist prompt receipt")
		return receipt, false
	}
	if conflict {
		writeJSON(w, http.StatusConflict, versionedPromptResponse{
			Status: "conflict", SessionID: sessionID, Receipt: receipt,
		})
		return receipt, false
	}
	if receipt.State != persistence.PromptReceiptAccepted {
		receipt, receiptErr = s.store.GetPromptDelivery(workspaceID, sessionID,
			body.DeliveryID, s.executionRuntimeID)
		if receiptErr != nil {
			writeError(w, http.StatusInternalServerError, "failed to reconcile prompt receipt")
			return receipt, false
		}
		writeJSON(w, http.StatusOK, versionedPromptResponse{
			Status: "duplicate", SessionID: sessionID, Receipt: receipt,
		})
		return receipt, false
	}
	if body.QueuedPrompt {
		// The queued message is taken when its prompt is admitted (admitQueuedInitialPrompt), not
		// now: SAM's own delivery of it until then is refused as not ready, not answered as a duplicate.
		// The same start sent again meanwhile (its 202 was lost) is answered as the first one was,
		// without a second start: that one's agent selection would find the first one's under way and
		// report a failed start.
		if !s.beginQueuedStart(workspaceID, sessionID, body.DeliveryID) {
			writeJSON(w, http.StatusAccepted, versionedPromptResponse{
				Status: "accepted", SessionID: sessionID, Receipt: receipt,
			})
			return receipt, false
		}
		return receipt, true
	}
	// As for a prompt (handleVersionedPromptDelivery), the first turn is on record before the receipt
	// is claimed and SAM hears "accepted".
	if err := s.recordAcceptedTurn(sessionID); err != nil {
		slog.Error("Agent start refused: its first turn could not be put on record",
			"workspace", workspaceID, "session", sessionID, "deliveryId", body.DeliveryID, "error", err)
		receipt.RuntimeIdentity = s.executionRuntimeID
		writeTurnNotSavedResponse(w, sessionID, receipt)
		return receipt, false
	}
	receipt, claimed, claimErr := s.store.ClaimPromptDelivery(workspaceID, sessionID,
		body.DeliveryID, s.executionRuntimeID)
	if claimErr != nil || !claimed {
		// A failed claim leaves the receipt open and SAM sends the start again, so the turn is not
		// continued after a restart as well. Not claimable means another start of this delivery took
		// it: the chat's turn on record is that start's.
		if claimErr != nil {
			// Unless a prompt holds the host: that turn on record is its own.
			host.UnlessPromptHeld(func() { s.rememberTurnEnded(sessionID, false) })
		}
		writeJSON(w, http.StatusConflict, versionedPromptResponse{
			Status: "not_ready", SessionID: sessionID, Receipt: receipt,
		})
		return receipt, false
	}
	return receipt, true
}

func (s *Server) selectAgentForInitialPrompt(host *acp.SessionHost, input agentInitialPrompt, observer acp.PromptTerminalObserver) bool {
	workspaceID, sessionID, agentType := input.workspaceID, input.sessionID, input.agentType
	ctx := context.Background()
	s.sessionHostMu.Lock()
	freshWorkspace := s.sessionTaskCtx[workspaceID+":"+sessionID].FreshWorkspace
	s.sessionHostMu.Unlock()

	// Idempotency: if the host is already prompting, a prompt is in progress —
	// do not send a duplicate. If already ready, skip agent selection.
	currentStatus := host.Status()
	if currentStatus == acp.HostPrompting {
		slog.Info("Agent already processing a prompt, skipping duplicate",
			"workspace", workspaceID, "session", sessionID)
		if observer != nil {
			observer("error", errors.New("agent is already processing another prompt"))
		}
		return false
	}
	if currentStatus == acp.HostReady {
		slog.Info("Agent already running, skipping SelectAgent",
			"workspace", workspaceID, "session", sessionID)
	} else {
		if input.queuedDeliveryID == "" {
			s.rememberTurnStarted(sessionID) // a restart from here on loses the first message as well
		}
		if ran, _ := host.SelectAgent(ctx, agentType); !ran {
			// Another selection was already starting the agent: another start, the browser, a restart
			// resume or a restore. Its "starting" is not this start's failure, and it may not send this
			// start's prompt. Wait for it to resolve, then carry on from the status it left.
			slog.Info("Agent start waiting for the agent selection already in progress",
				"workspace", workspaceID, "session", sessionID)
			host.WaitForAgentSelection(ctx)
		}

		// A queued wake message may already be using the agent we just selected.
		// Its accepted prompt consumed the next-prompt instructions. It is not a startup failure.
		// That prompt's own turn end (OnTurnEnded) clears the turn remembered above.
		// Read the status once: a wake admitted between two reads would turn ready into
		// prompting and be taken for a failed start, ending its turn on record.
		selected := host.Status()
		if selected == acp.HostPrompting {
			if observer != nil {
				observer("error", errors.New("agent is already processing another prompt"))
			}
			return false
		}

		if selected != acp.HostReady {
			if s.agentsAreEnding() && s.isRemembered(sessionID) {
				// The restart cut the start short; the next agent continues the first turn. A chat
				// with no record (not kept, or not saved) ends with this agent, so it fails as before.
				slog.Info("Agent start cut short by a restart", "workspace", workspaceID, "session", sessionID)
				return false
			}
			s.rememberTurnEnded(sessionID, false)
			s.reportInitialAgentStartFailure(host, input, observer, freshWorkspace)
			return false
		}
	}

	if input.queuedDeliveryID == "" && s.queuedStartUnderWay(workspaceID, sessionID) {
		// A queued start of this chat carries the person's message as its first prompt. This start's
		// prompt (SAM's recovery text, sent again in another shape) would answer that message too, so it
		// leaves the chat to the queued start; if that start does not admit the message, SAM delivers it.
		slog.Info("Agent start left to the queued start of this chat",
			"workspace", workspaceID, "session", sessionID)
		// The turn this start put on record is not run. A prompt already holding the host keeps its own.
		host.UnlessPromptHeld(func() { s.rememberTurnEnded(sessionID, false) })
		if observer != nil {
			observer("error", errors.New("a queued start of this chat carries its message"))
		}
		return false
	}
	return true
}

func (s *Server) reportInitialAgentStartFailure(host *acp.SessionHost, input agentInitialPrompt, observer acp.PromptTerminalObserver, freshWorkspace bool) {
	workspaceID, sessionID, agentType := input.workspaceID, input.sessionID, input.agentType
	errMsg := "Agent failed to start for task-driven session"
	slog.Error(errMsg, "workspace", workspaceID, "session", sessionID, "status", string(host.Status()))
	s.appendNodeEvent(workspaceID, "error", "agent_session.start_failed", errMsg, map[string]interface{}{
		"sessionId": sessionID,
		"agentType": agentType,
	})

	// Fire the completion callback with error so the control plane
	// can transition the task to failed.
	promptErr := fmt.Errorf("%s: agent status is %s", errMsg, host.Status())
	if stateErr := host.StateDirectoryFailure(); stateErr != nil {
		promptErr = stateErr
	}
	if cb := host.OnPromptCompleteCallback(); cb != nil {
		// Initial startup failure must reach bounded snapshot/sleep even in conversation mode.
		// Agent history says nothing about filesystem work from terminals or other tools. The name can
		// also follow a repeated start, so the callback carries priorPromptAccepted beside it.
		stopReason := fatalErrorStopReason
		if freshWorkspace {
			stopReason = agentStartupFailedStopReason
		}
		cb(stopReason, promptErr)
	}
	if observer != nil {
		observer("error", promptErr)
	}
}

func (s *Server) registerAgentStartContext(w http.ResponseWriter, workspaceID, sessionID, runtimeProjectID string, body *agentSessionStartRequest) bool {
	hostKey := workspaceID + ":" + sessionID
	// Always store profile overrides so getOrCreateSessionHost can apply them.
	// Even empty overrides are stored to distinguish "no profile" from "not set".
	s.sessionHostMu.Lock()
	if s.workspaceRestorePendingLocked(workspaceID) || s.workspaceCreationPendingLocked(workspaceID) {
		s.sessionHostMu.Unlock()
		writeError(w, http.StatusConflict, "workspace session bootstrap is in progress")
		return false
	}
	if s.requestProjectConflicts(workspaceID, body.ProjectID) {
		s.sessionHostMu.Unlock()
		writeError(w, http.StatusBadRequest, "projectId does not match the workspace's project")
		return false
	}
	if s.sessionTaskCtx == nil {
		s.sessionTaskCtx = make(map[string]taskCallbackContext)
	}
	s.sessionProfileOvr[hostKey] = profileOverrides{
		StartFingerprint: s.sessionProfileOvr[hostKey].StartFingerprint,
		SettingsResolved: body.SettingsResolved,
		Model:            body.Model,
		PermissionMode:   body.PermissionMode,
		Effort:           body.Effort,
		OpencodeProvider: body.OpencodeProvider,
		OpencodeBaseURL:  body.OpencodeBaseURL,
	}
	taskID := strings.TrimSpace(body.TaskID)
	projectIDForTask := strings.TrimSpace(body.ProjectID)
	if projectIDForTask == "" {
		projectIDForTask = strings.TrimSpace(runtimeProjectID)
	}
	if taskID != "" && projectIDForTask != "" {
		taskMode := strings.TrimSpace(body.TaskMode)
		if taskMode == "" {
			taskMode = config.TaskModeTask
		}
		s.sessionTaskCtx[hostKey] = taskCallbackContext{
			ProjectID:      projectIDForTask,
			TaskID:         taskID,
			WorkspaceID:    workspaceID,
			TaskMode:       taskMode,
			FreshWorkspace: body.FreshWorkspace,
		}
	} else {
		delete(s.sessionTaskCtx, hostKey)
	}
	s.sessionHostMu.Unlock()
	if taskID != "" && projectIDForTask != "" {
		s.updateResourceHistoryAttribution(workspaceID, projectIDForTask, "", taskID)
	}
	return true
}

// admitQueuedInitialPrompt admits a start's queued message the way a delivered prompt is admitted
// (handleVersionedPromptDelivery): its turn goes on record, then its receipt is claimed, and only
// then does it run. If either step fails, or another prompt holds the agent, the prompt is let go
// quietly and the receipt stays open, so SAM's own delivery of the message is taken instead.
func (s *Server) admitQueuedInitialPrompt(ctx context.Context, host *acp.SessionHost, input agentInitialPrompt, reqID, params []byte, observer acp.PromptTerminalObserver, fingerprints ...string) {
	workspaceID, sessionID, deliveryID := input.workspaceID, input.sessionID, input.queuedDeliveryID
	takeDelivery := func() error {
		if err := s.recordAcceptedTurn(sessionID); err != nil {
			return err
		}
		_, claimed, err := s.store.ClaimPromptDelivery(workspaceID, sessionID, deliveryID, s.executionRuntimeID)
		if claimed {
			// The receipt is in flight now: SAM takes the message as delivered, so it must run. An error
			// here is only from reading the row back.
			return nil
		}
		if err == nil {
			err = errors.New("delivery receipt was not claimable")
		}
		if err != nil {
			s.rememberTurnEnded(sessionID, false) // the turn just put on record will not run
		}
		return err
	}
	accepted, ok, err := host.AcceptPromptRecorded(ctx, reqID, params, "server", true, deliveryID, observer, takeDelivery)
	if err != nil || !ok {
		slog.Info("Queued message left for its own delivery", "workspace", workspaceID,
			"session", sessionID, "deliveryId", deliveryID, "admitted", ok, "error", err)
		return
	}
	if len(fingerprints) > 0 {
		s.rememberSessionStartFingerprint(workspaceID+":"+sessionID, fingerprints[0])
	}
	accepted.Run()
}

// beginQueuedStart marks a queued start as under way until its goroutine ends (endQueuedStart), and
// reports whether no start of that delivery was under way already. Admitted, the delivery's receipt
// is claimed and a repeat is answered as a duplicate; not admitted, the receipt stays open and the
// next start of it runs again.
func (s *Server) beginQueuedStart(workspaceID, sessionID, deliveryID string) bool {
	key := workspaceID + ":" + sessionID + ":" + deliveryID
	s.queuedStartsMu.Lock()
	defer s.queuedStartsMu.Unlock()
	if _, running := s.queuedStarts[key]; running {
		return false
	}
	if s.queuedStarts == nil {
		s.queuedStarts = map[string]struct{}{}
	}
	s.queuedStarts[key] = struct{}{}
	return true
}

// queuedStartUnderWay reports whether a queued start of this chat is under way (beginQueuedStart).
func (s *Server) queuedStartUnderWay(workspaceID, sessionID string) bool {
	prefix := workspaceID + ":" + sessionID + ":"
	s.queuedStartsMu.Lock()
	defer s.queuedStartsMu.Unlock()
	for key := range s.queuedStarts {
		if strings.HasPrefix(key, prefix) {
			return true
		}
	}
	return false
}

func (s *Server) endQueuedStart(workspaceID, sessionID, deliveryID string) {
	s.queuedStartsMu.Lock()
	defer s.queuedStartsMu.Unlock()
	delete(s.queuedStarts, workspaceID+":"+sessionID+":"+deliveryID)
}
