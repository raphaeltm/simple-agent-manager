package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/workspace/vm-agent/internal/acp"
	"github.com/workspace/vm-agent/internal/persistence"
)

func (s *Server) handleAcpInteractionAnswer(w http.ResponseWriter, r *http.Request) {
	workspaceID := r.PathValue("workspaceId")
	sessionID := r.PathValue("sessionId")
	interactionID := strings.TrimSpace(r.PathValue("interactionId"))
	if workspaceID == "" || sessionID == "" || interactionID == "" {
		writeError(w, http.StatusBadRequest, "workspaceId, sessionId, and interactionId are required")
		return
	}
	if !s.requireNodeManagementAuth(w, r, workspaceID) {
		return
	}
	hostKey := workspaceID + ":" + sessionID
	s.sessionHostMu.Lock()
	host := s.sessionHosts[hostKey]
	s.sessionHostMu.Unlock()
	if host == nil || host.Status() == acp.HostStopped || host.Status() == acp.HostError {
		writeError(w, http.StatusNotFound, "no active agent session found")
		return
	}

	var body acpInteractionAnswerRequest
	r.Body = http.MaxBytesReader(w, r.Body, host.AcpInteractionResponseMaxBytes())
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	body.InteractionID = strings.TrimSpace(body.InteractionID)
	body.Generation = strings.TrimSpace(body.Generation)
	body.RuntimeIdentity = strings.TrimSpace(body.RuntimeIdentity)
	if body.ProtocolVersion != vmExecutionProtocolVersion {
		writeJSON(w, http.StatusBadRequest, map[string]interface{}{
			"error":             "unsupported_protocol_version",
			"supportedVersions": []int{vmExecutionProtocolVersion},
		})
		return
	}
	if body.InteractionID != interactionID || !validExecutionProtocolID(body.InteractionID, maxAcpInteractionIDLength) {
		writeError(w, http.StatusBadRequest, "interactionId has an invalid format")
		return
	}
	if _, err := uuid.Parse(body.InteractionID); err != nil {
		writeError(w, http.StatusBadRequest, "interactionId must be a UUID")
		return
	}
	if !validExecutionProtocolID(body.Generation, maxAcpInteractionGenerationLength) {
		writeError(w, http.StatusBadRequest, "generation has an invalid format")
		return
	}
	if _, err := uuid.Parse(body.Generation); err != nil {
		writeError(w, http.StatusBadRequest, "generation must be a UUID")
		return
	}
	if err := acp.ValidateAcpInteractionDecision(body.Decision); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if body.RuntimeIdentity != s.executionRuntimeID {
		writeJSON(w, http.StatusConflict, acpInteractionAnswerResponse{
			Status:          "stale_generation",
			InteractionID:   body.InteractionID,
			Generation:      body.Generation,
			RuntimeIdentity: s.executionRuntimeID,
		})
		return
	}

	status := host.ResolveAcpInteractionAnswer(body.InteractionID, body.Generation, body.Decision)
	writeJSON(w, http.StatusOK, acpInteractionAnswerResponse{
		Status:          status,
		InteractionID:   body.InteractionID,
		Generation:      body.Generation,
		RuntimeIdentity: s.executionRuntimeID,
	})
}

func (s *Server) handleAgentCapabilities(w http.ResponseWriter, r *http.Request) {
	workspaceID := r.PathValue("workspaceId")
	if workspaceID == "" {
		writeError(w, http.StatusBadRequest, workspaceIDRequiredMessage)
		return
	}
	if !s.requireNodeManagementAuth(w, r, workspaceID) {
		return
	}
	writeJSON(w, http.StatusOK, s.agentCapabilities())
}

func (s *Server) agentCapabilities() map[string]interface{} {
	return map[string]interface{}{
		"protocolVersion": vmExecutionProtocolVersion,
		"runtimeIdentity": s.executionRuntimeID,
		"sessionRuntimeContract": map[string]interface{}{
			"supported": true,
			"version":   1,
		},
		"promptReceipts": map[string]interface{}{
			"supported": true,
			"lookup":    true,
			"states": []string{persistence.PromptReceiptAccepted, persistence.PromptReceiptInFlight,
				persistence.PromptReceiptCompleted, persistence.PromptReceiptAmbiguous},
		},
		"interactions": map[string]interface{}{
			"supported":         true,
			"version":           acpInteractionCapabilityVersion,
			"answerEndpoint":    true,
			"permissionBridge":  true,
			"formBridge":        true,
			"urlBridge":         true,
			"deliverySemantics": "best_effort_no_wake",
			"noWaiterStatus":    "no_waiter",
			"staleStatus":       "stale_generation",
		},
		"steering": steeringCapability(),
		// Restart/rebuild accept a delivered callbackToken and rotate sam-mcp tokens.
		"callbackTokenRotation": true,
		// SAM's entry may be an Instant chat's internal address, http://sam-tools.internal/s/<id>/mcp,
		// with a stand-in token; the same constant decides whether this agent accepts it.
		"samToolsLocalAddress": acp.SamToolsLocalAddressSupported,
		// A versioned start may carry a queued prompt delivery as its initial prompt
		// (agentSessionStartRequest.QueuedPrompt).
		"queuedPromptStart": true,
		"checkpointRollover": map[string]interface{}{
			"supported": true,
			"automatic": false,
			"states": []string{persistence.RolloverAccepted, persistence.RolloverInProgress,
				persistence.RolloverCompleted, persistence.RolloverSuperseded, persistence.RolloverFailed},
			"defaultGraceMs":     s.config.ACPCheckpointPreemptGrace.Milliseconds(),
			"maxGraceMs":         s.config.ACPCheckpointPreemptMaxGrace.Milliseconds(),
			"operationTimeoutMs": s.config.ACPCheckpointRolloverTimeout.Milliseconds(),
		},
	}
}

func (s *Server) handleCheckpointRollover(w http.ResponseWriter, r *http.Request) {
	workspaceID := r.PathValue("workspaceId")
	sessionID := r.PathValue("sessionId")
	if workspaceID == "" || sessionID == "" {
		writeError(w, http.StatusBadRequest, "workspaceId and sessionId are required")
		return
	}
	if !s.requireNodeManagementAuth(w, r, workspaceID) {
		return
	}
	var body struct {
		ProtocolVersion int    `json:"protocolVersion"`
		OperationID     string `json:"operationId"`
		GraceMs         *int64 `json:"graceMs,omitempty"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	body.OperationID = strings.TrimSpace(body.OperationID)
	if body.ProtocolVersion != vmExecutionProtocolVersion {
		writeJSON(w, http.StatusBadRequest, map[string]interface{}{
			"error":             "unsupported_protocol_version",
			"supportedVersions": []int{vmExecutionProtocolVersion},
		})
		return
	}
	if !validExecutionProtocolID(body.OperationID, maxRolloverOperationIDLength) {
		writeError(w, http.StatusBadRequest, "operationId has an invalid format")
		return
	}
	grace := s.config.ACPCheckpointPreemptGrace
	if body.GraceMs != nil {
		if *body.GraceMs < 0 {
			writeError(w, http.StatusBadRequest, "graceMs must be non-negative")
			return
		}
		if *body.GraceMs > s.config.ACPCheckpointPreemptMaxGrace.Milliseconds() {
			writeError(w, http.StatusBadRequest, "graceMs exceeds the advertised maximum")
			return
		}
		grace = time.Duration(*body.GraceMs) * time.Millisecond
	}
	if grace > s.config.ACPCheckpointPreemptMaxGrace {
		writeError(w, http.StatusBadRequest, "graceMs exceeds the advertised maximum")
		return
	}

	hostKey := workspaceID + ":" + sessionID
	s.sessionHostMu.Lock()
	host := s.sessionHosts[hostKey]
	s.sessionHostMu.Unlock()
	if host == nil {
		writeError(w, http.StatusNotFound, "no active agent session found")
		return
	}
	hash := promptDeliveryFingerprint(body.ProtocolVersion, body.OperationID, grace.String())
	op, _, conflict, err := s.store.AcceptCheckpointRollover(workspaceID, sessionID,
		body.OperationID, body.ProtocolVersion, hash)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to persist rollover operation")
		return
	}
	if conflict {
		writeJSON(w, http.StatusConflict, map[string]interface{}{
			"error":       "operation_id_conflict",
			"operationId": body.OperationID,
		})
		return
	}
	if op.State != persistence.RolloverAccepted {
		op, err = s.store.GetCheckpointRollover(workspaceID, sessionID, body.OperationID, s.executionRuntimeID)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "failed to reconcile rollover operation")
			return
		}
		writeJSON(w, http.StatusOK, op)
		return
	}
	op, started, err := s.store.StartCheckpointRollover(workspaceID, sessionID,
		body.OperationID, s.executionRuntimeID)
	if err != nil || !started {
		writeError(w, http.StatusConflict, "rollover operation could not be started")
		return
	}
	go s.runCheckpointRollover(host, workspaceID, sessionID, body.OperationID, grace)
	writeJSON(w, http.StatusAccepted, op)
}

func (s *Server) runCheckpointRollover(host *acp.SessionHost, workspaceID, sessionID, operationID string, grace time.Duration) {
	ctx, cancel := context.WithTimeout(context.Background(), s.config.ACPCheckpointRolloverTimeout)
	defer cancel()
	result, err := host.CheckpointRollover(ctx, grace)
	state := result.State
	if state == "" {
		state = persistence.RolloverFailed
		result.ErrorCode = "rollover_failed"
		result.ErrorMessage = "checkpoint rollover failed"
	}
	if err != nil && result.ErrorMessage == "" {
		result.ErrorMessage = "checkpoint rollover failed"
	}
	if persistErr := s.store.CompleteCheckpointRollover(workspaceID, sessionID, operationID,
		s.executionRuntimeID, state, result.Forced, result.ACPSessionID,
		result.ErrorCode, result.ErrorMessage); persistErr != nil {
		slog.Error("Failed to complete checkpoint rollover operation", "workspace", workspaceID,
			"session", sessionID, "operationId", operationID, "error", persistErr)
	}
}

func (s *Server) handleGetCheckpointRollover(w http.ResponseWriter, r *http.Request) {
	workspaceID := r.PathValue("workspaceId")
	sessionID := r.PathValue("sessionId")
	operationID := strings.TrimSpace(r.PathValue("operationId"))
	if workspaceID == "" || sessionID == "" || !validExecutionProtocolID(operationID, maxRolloverOperationIDLength) {
		writeError(w, http.StatusBadRequest, "workspaceId, sessionId, and operationId are required")
		return
	}
	if !s.requireNodeManagementAuth(w, r, workspaceID) {
		return
	}
	op, err := s.store.GetCheckpointRollover(workspaceID, sessionID, operationID, s.executionRuntimeID)
	if errors.Is(err, sql.ErrNoRows) {
		writeError(w, http.StatusNotFound, "checkpoint rollover operation not found")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to read checkpoint rollover operation")
		return
	}
	writeJSON(w, http.StatusOK, op)
}

func (s *Server) handleCancelAgentSession(w http.ResponseWriter, r *http.Request) {
	workspaceID := r.PathValue("workspaceId")
	sessionID := r.PathValue("sessionId")
	if workspaceID == "" || sessionID == "" {
		writeError(w, http.StatusBadRequest, "workspaceId and sessionId are required")
		return
	}
	if !s.requireNodeManagementAuth(w, r, workspaceID) {
		return
	}

	// Look up the existing SessionHost for this session.
	hostKey := workspaceID + ":" + sessionID
	s.sessionHostMu.Lock()
	host := s.sessionHosts[hostKey]
	s.sessionHostMu.Unlock()

	if host == nil {
		writeError(w, http.StatusNotFound, "no active agent session found")
		return
	}

	// Only cancel if a prompt is actually in flight.
	if !host.IsPrompting() {
		writeJSON(w, http.StatusConflict, map[string]interface{}{
			"status":  "idle",
			"message": "No prompt in flight to cancel",
		})
		return
	}

	host.CancelPromptFromControlPlane()

	slog.Info("Agent session prompt cancelled via HTTP", "workspace", workspaceID, "session", sessionID)
	s.appendNodeEvent(workspaceID, "info", "agent_session.prompt_cancelled", "Agent prompt cancelled via HTTP", map[string]interface{}{
		"sessionId": sessionID,
	})

	writeJSON(w, http.StatusOK, map[string]interface{}{
		"status":  "cancelled",
		"message": "Prompt cancel signal sent",
	})
}
