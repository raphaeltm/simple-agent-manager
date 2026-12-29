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
	"github.com/workspace/vm-agent/internal/agentsessions"
	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/persistence"
)

// handleStartAgentSession starts an agent process and sends an initial prompt
// for a previously created agent session. This is the missing link for task-driven
// workspaces: the control plane creates the session (handleCreateAgentSession),
// then starts the agent with the task description as the initial prompt.
//
// The agent starts and runs headlessly — no browser WebSocket is required.
// When a browser connects later, it receives full message replay.
// The OnPromptComplete callback reports task status without publishing repository changes.
func (s *Server) handleStartAgentSession(w http.ResponseWriter, r *http.Request) {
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
		ProtocolVersion  int                             `json:"protocolVersion,omitempty"`
		DeliveryID       string                          `json:"deliveryId,omitempty"`
		MessageID        string                          `json:"messageId,omitempty"`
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
		// InjectedInstructions is SAM-managed system-injected prompt text (e.g. the
		// get_instructions reminder). Delivered to the agent as model input but
		// mirrored as a separate origin="system" user message the UI collapses.
		InjectedInstructions string `json:"injectedInstructions,omitempty"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	if strings.TrimSpace(body.AgentType) == "" {
		writeError(w, http.StatusBadRequest, "agentType is required")
		return
	}
	if strings.TrimSpace(body.InitialPrompt) == "" {
		writeError(w, http.StatusBadRequest, "initialPrompt is required")
		return
	}
	if err := acp.ValidateAcpInteractionRuntimeConfig(body.AcpInteractions); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	body.DeliveryID = strings.TrimSpace(body.DeliveryID)
	body.MessageID = strings.TrimSpace(body.MessageID)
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

	session, exists := s.agentSessions.Get(workspaceID, sessionID)
	if !exists {
		writeError(w, http.StatusNotFound, "session not found")
		return
	}
	if session.Status != agentsessions.StatusRunning {
		writeError(w, http.StatusConflict, "session is not running")
		return
	}

	runtime, ok := s.getWorkspaceRuntime(workspaceID)
	if !ok {
		writeError(w, http.StatusNotFound, "workspace not found")
		return
	}

	hostKey := workspaceID + ":" + sessionID
	mcpServers, err := normalizeMcpServers(body.McpServers)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	startFingerprint := evictionStartFingerprint(body)
	if s.respondToEvictionOwnedStart(w, workspaceID, sessionID, startFingerprint, body.ProtocolVersion, body.DeliveryID, agentStartDeliveryFingerprint(body.ProtocolVersion, body.MessageID, body.InitialPrompt, body.InjectedInstructions, body.AcpInteractions)) {
		return
	}
	// Always store profile overrides so getOrCreateSessionHost can apply them.
	// Even empty overrides are stored to distinguish "no profile" from "not set".
	s.sessionHostMu.Lock()
	if s.workspaceRestorePendingLocked(workspaceID) || s.workspaceCreationPendingLocked(workspaceID) {
		s.sessionHostMu.Unlock()
		writeError(w, http.StatusConflict, "workspace session bootstrap is in progress")
		return
	}
	if s.requestProjectConflicts(workspaceID, body.ProjectID) {
		s.sessionHostMu.Unlock()
		writeError(w, http.StatusBadRequest, "projectId does not match the workspace's project")
		return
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
		projectIDForTask = strings.TrimSpace(runtime.ProjectID)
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
	s.registerSessionMcpServers(workspaceID, sessionID, mcpServers)
	if body.Model != "" || body.PermissionMode != "" || body.Effort != "" || body.OpencodeProvider != "" || body.OpencodeBaseURL != "" {
		slog.Info("Profile overrides registered for agent session",
			"workspace", workspaceID, "session", sessionID,
			"model", body.Model, "permissionMode", body.PermissionMode, "effort", body.Effort,
			"opencodeProvider", body.OpencodeProvider,
			"opencodeBaseUrl", body.OpencodeBaseURL)
	}

	// Create or retrieve the SessionHost for this session.
	host := s.getOrCreateSessionHostForRestore(r.Context(), hostKey, workspaceID, sessionID, session, runtime, sessionHostCreationOptions{})
	if host == nil {
		writeError(w, http.StatusConflict, "workspace snapshot restore is in progress")
		return
	}
	s.refreshSessionSAMEnv(host, hostKey, workspaceID, session, runtime)
	s.rememberSession(workspaceID, sessionID, body.AgentType, body.AcpInteractions)
	s.appendNodeEvent(workspaceID, "info", "agent_session.starting", "Starting agent with initial prompt", map[string]interface{}{
		"sessionId": sessionID,
		"agentType": body.AgentType,
	})

	if body.DeliveryID != "" {
		hash := agentStartDeliveryFingerprint(body.ProtocolVersion, body.MessageID,
			body.InitialPrompt, body.InjectedInstructions, body.AcpInteractions)
		receipt, _, conflict, receiptErr := s.store.AcceptPromptDelivery(workspaceID, sessionID,
			body.DeliveryID, body.ProtocolVersion, hash)
		if receiptErr != nil {
			writeError(w, http.StatusInternalServerError, "failed to persist prompt receipt")
			return
		}
		if conflict {
			writeJSON(w, http.StatusConflict, versionedPromptResponse{
				Status: "conflict", SessionID: sessionID, Receipt: receipt,
			})
			return
		}
		if receipt.State != persistence.PromptReceiptAccepted {
			receipt, receiptErr = s.store.GetPromptDelivery(workspaceID, sessionID,
				body.DeliveryID, s.executionRuntimeID)
			if receiptErr != nil {
				writeError(w, http.StatusInternalServerError, "failed to reconcile prompt receipt")
				return
			}
			writeJSON(w, http.StatusOK, versionedPromptResponse{
				Status: "duplicate", SessionID: sessionID, Receipt: receipt,
			})
			return
		}
		receipt, claimed, claimErr := s.store.ClaimPromptDelivery(workspaceID, sessionID,
			body.DeliveryID, s.executionRuntimeID)
		if claimErr != nil || !claimed {
			writeJSON(w, http.StatusConflict, versionedPromptResponse{
				Status: "not_ready", SessionID: sessionID, Receipt: receipt,
			})
			return
		}
		s.configureStartInteractions(host, workspaceID, sessionID, body.AcpInteractions)
		observer := s.promptReceiptObserver(workspaceID, sessionID, body.DeliveryID)
		go s.startAgentWithPromptObserved(host, workspaceID, sessionID, body.AgentType,
			body.InitialPrompt, body.InjectedInstructions, body.MessageID, observer, startFingerprint)
		writeJSON(w, http.StatusAccepted, versionedPromptResponse{
			Status: "accepted", SessionID: sessionID, Receipt: receipt,
		})
		return
	}

	// Start agent and send initial prompt in a background goroutine.
	// The endpoint returns 202 immediately — the agent runs asynchronously.
	s.configureStartInteractions(host, workspaceID, sessionID, body.AcpInteractions)
	go s.startAgentWithPrompt(host, workspaceID, sessionID, body.AgentType, body.InitialPrompt, body.InjectedInstructions, startFingerprint)

	writeJSON(w, http.StatusAccepted, map[string]interface{}{
		"status":    "starting",
		"sessionId": sessionID,
	})
}

// configureStartInteractions gives the host the start's interaction settings, and keeps them for
// every later host of the chat (a wake, a host made after a restart), so none of them gets older ones.
func (s *Server) configureStartInteractions(host *acp.SessionHost, workspaceID, sessionID string, interactions acp.AcpInteractionRuntimeConfig) {
	// One unit under sessionHostMu, so two overlapping starts cannot leave the host and the kept
	// settings with different values. The host factory calls ConfigureAcpInteractions under the same
	// lock, so the order is the existing one.
	s.sessionHostMu.Lock()
	defer s.sessionHostMu.Unlock()
	host.ConfigureAcpInteractions(interactions)
	if s.sessionManualInteractionConfig == nil {
		s.sessionManualInteractionConfig = make(map[string]acp.AcpInteractionRuntimeConfig)
	}
	s.sessionManualInteractionConfig[workspaceID+":"+sessionID] = interactions
}

func buildInitialPromptParams(initialPrompt, injectedInstructions string) ([]byte, error) {
	return buildInitialPromptParamsWithMessageID(initialPrompt, injectedInstructions, "")
}

func buildInitialPromptParamsWithMessageID(initialPrompt, injectedInstructions, messageID string) ([]byte, error) {
	promptBlocks := []map[string]interface{}{
		{"type": "text", "text": initialPrompt},
	}
	if strings.TrimSpace(injectedInstructions) != "" {
		promptBlocks = append(promptBlocks, map[string]interface{}{
			"type":  "text",
			"text":  injectedInstructions,
			"_meta": map[string]interface{}{acp.MetaOriginKey: acp.OriginSystem},
		})
	}
	return json.Marshal(map[string]interface{}{
		"messageId": messageID,
		"prompt":    promptBlocks,
	})
}

// startAgentWithPrompt runs SelectAgent and then sends the initial prompt.
// Called as a goroutine from handleStartAgentSession.
func (s *Server) startAgentWithPrompt(host *acp.SessionHost, workspaceID, sessionID, agentType, initialPrompt, injectedInstructions string, fingerprints ...string) {
	s.startAgentWithPromptObserved(host, workspaceID, sessionID, agentType, initialPrompt, injectedInstructions, "", nil, fingerprints...)
}

func (s *Server) startAgentWithPromptObserved(host *acp.SessionHost, workspaceID, sessionID, agentType, initialPrompt, injectedInstructions, messageID string, observer acp.PromptTerminalObserver, fingerprints ...string) {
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
		return
	}
	if currentStatus == acp.HostReady {
		slog.Info("Agent already running, skipping SelectAgent",
			"workspace", workspaceID, "session", sessionID)
	} else {
		s.rememberTurnStarted(sessionID) // a restart from here on loses the first message as well
		host.SelectAgent(ctx, agentType)

		if host.Status() != acp.HostReady {
			if s.agentsAreEnding() && s.isRemembered(sessionID) {
				// The restart cut the start short; the next agent continues the first turn. A chat
				// with no record (not kept, or not saved) ends with this agent, so it fails as before.
				slog.Info("Agent start cut short by a restart", "workspace", workspaceID, "session", sessionID)
				return
			}
			s.rememberTurnEnded(sessionID, false)
			errMsg := "Agent failed to start for task-driven session"
			slog.Error(errMsg, "workspace", workspaceID, "session", sessionID, "status", string(host.Status()))
			s.appendNodeEvent(workspaceID, "error", "agent_session.start_failed", errMsg, map[string]interface{}{
				"sessionId": sessionID,
				"agentType": agentType,
			})

			// Fire the completion callback with error so the control plane
			// can transition the task to failed.
			promptErr := fmt.Errorf("%s: agent status is %s", errMsg, host.Status())
			if cb := host.OnPromptCompleteCallback(); cb != nil {
				// Initial startup failure must reach bounded snapshot/sleep even in conversation mode.
				// Agent history says nothing about filesystem work from terminals or other tools.
				stopReason := fatalErrorStopReason
				if freshWorkspace {
					stopReason = agentStartupFailedStopReason
				}
				cb(stopReason, promptErr)
			}
			if observer != nil {
				observer("error", promptErr)
			}
			return
		}
	}

	slog.Info("Agent ready, sending initial prompt",
		"workspace", workspaceID, "session", sessionID, "agentType", agentType)
	s.appendNodeEvent(workspaceID, "info", "agent_session.prompt_sent", "Sending initial task prompt to agent", map[string]interface{}{
		"sessionId": sessionID,
		"agentType": agentType,
	})

	// Build JSON-RPC params matching what HandlePrompt expects. The visible task
	// prompt is one block; SAM-injected instructions (e.g. the get_instructions
	// reminder) are a SEPARATE block carrying the origin marker in _meta. Both are
	// sent to the agent as model input, but the injected block is mirrored as a
	// distinct origin="system" user message the UI collapses. The marker rides the
	// INBOUND JSON-RPC params (parsed by parsePromptBlocks) — it is read in-process
	// before any SDK marshaling, so it reaches persistence even though the SDK
	// strips _meta on outbound serialization.
	promptParams, err := buildInitialPromptParamsWithMessageID(initialPrompt, injectedInstructions, messageID)
	if err != nil {
		slog.Error("Failed to encode initial prompt", "workspace", workspaceID, "session", sessionID, "error", err)
		if observer != nil {
			observer("error", err)
		}
		if cb := host.OnPromptCompleteCallback(); cb != nil {
			cb("error", err)
		}
		return
	}
	syntheticReqID, _ := json.Marshal("server-initiated-1")

	// HandlePrompt blocks until the agent completes. The OnPromptComplete
	// callback fires automatically, reporting task status without publishing repository changes.
	// trustedSource=true: this is the SAM-built initial task prompt, the only
	// legitimate origin=system producer (the injected instructions block).
	accepted, ok := host.AcceptPrompt(ctx, syntheticReqID, promptParams, "server", true, "", observer)
	if !ok {
		if observer == nil {
			return
		}
		promptErr := errors.New("initial prompt was not accepted by the session host")
		observer("error", promptErr)
		if cb := host.OnPromptCompleteCallback(); cb != nil {
			cb("error", promptErr)
		}
		return
	}
	if len(fingerprints) > 0 {
		s.rememberSessionStartFingerprint(workspaceID+":"+sessionID, fingerprints[0])
	}
	accepted.Run()
}
