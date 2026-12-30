package server

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strings"

	"github.com/workspace/vm-agent/internal/acp"
	"github.com/workspace/vm-agent/internal/agentsessions"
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

	body, valid := decodeAgentSessionStart(w, r)
	if !valid {
		return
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
	startFingerprint := evictionStartFingerprint(*body)
	if s.respondToEvictionOwnedStart(w, workspaceID, sessionID, startFingerprint, body.ProtocolVersion, body.DeliveryID, agentStartReceiptFingerprint(body)) {
		return
	}
	if !s.registerAgentStartContext(w, workspaceID, sessionID, runtime.ProjectID, body) {
		return
	}
	s.registerSessionMcpServers(workspaceID, sessionID, mcpServers)
	logAgentSessionStartOverrides(workspaceID, sessionID, body)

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
		receipt, accepted := s.claimAgentSessionStart(w, host, workspaceID, sessionID, body)
		if !accepted {
			return
		}
		s.configureStartInteractions(host, workspaceID, sessionID, body.AcpInteractions)
		host.SetNextPromptNote(body.InjectedInstructions, true)
		observer := s.promptReceiptObserver(workspaceID, sessionID, body.DeliveryID)
		input := agentInitialPrompt{workspaceID, sessionID, body.AgentType, body.InitialPrompt, "", body.MessageID, ""}
		if body.QueuedPrompt {
			input.queuedDeliveryID = body.DeliveryID
		}
		go s.startAgentWithPromptObserved(host, input, observer, startFingerprint)
		writeJSON(w, http.StatusAccepted, versionedPromptResponse{
			Status: "accepted", SessionID: sessionID, Receipt: receipt,
		})
		return
	}

	// Start agent and send initial prompt in a background goroutine.
	// The endpoint returns 202 immediately — the agent runs asynchronously.
	s.configureStartInteractions(host, workspaceID, sessionID, body.AcpInteractions)
	// Publish before asynchronous selection can make the host ready. A queued wake message
	// can win admission before the bootstrap prompt; it must receive these instructions too.
	// In particular this carries failedRestoreAgentInstructions from the existing API path.
	host.SetNextPromptNote(body.InjectedInstructions, true)
	// SAM takes the 202 as the first message delivered; a restart from here on continues it.
	if err := s.recordAcceptedTurn(sessionID); err != nil {
		slog.Error("Agent start refused: its first turn could not be put on record",
			"workspace", workspaceID, "session", sessionID, "error", err)
		writeError(w, http.StatusServiceUnavailable, "the chat's first turn could not be saved")
		return
	}
	go s.startAgentWithPrompt(host, workspaceID, sessionID, body.AgentType, body.InitialPrompt, "", startFingerprint)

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

type agentInitialPrompt struct {
	workspaceID, sessionID, agentType              string
	initialPrompt, injectedInstructions, messageID string
	// queuedDeliveryID is the queued message's delivery when the start carries it (queuedPrompt).
	// Its receipt is claimed only when the prompt is admitted, after its turn is on record, so a
	// start that fails or is overtaken leaves the delivery open for SAM to send again.
	queuedDeliveryID string
}

// startAgentWithPrompt runs SelectAgent and then sends the initial prompt.
// Called as a goroutine from handleStartAgentSession.
func (s *Server) startAgentWithPrompt(host *acp.SessionHost, workspaceID, sessionID, agentType, initialPrompt, injectedInstructions string, fingerprints ...string) {
	s.startAgentWithPromptObserved(host, agentInitialPrompt{workspaceID, sessionID, agentType, initialPrompt, injectedInstructions, "", ""}, nil, fingerprints...)
}

func (s *Server) startAgentWithPromptObserved(host *acp.SessionHost, input agentInitialPrompt, observer acp.PromptTerminalObserver, fingerprints ...string) {
	workspaceID, sessionID, agentType := input.workspaceID, input.sessionID, input.agentType
	initialPrompt, injectedInstructions, messageID := input.initialPrompt, input.injectedInstructions, input.messageID
	ctx := context.Background()
	// Until a queued message is admitted nothing has taken it: a failure before that leaves its
	// receipt open instead of completing it, so SAM's own delivery runs it later.
	preAdmission := observer
	if input.queuedDeliveryID != "" {
		preAdmission = nil
		defer s.endQueuedStart(workspaceID, sessionID, input.queuedDeliveryID)
	}
	if !s.selectAgentForInitialPrompt(host, input, preAdmission) {
		return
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
		if input.queuedDeliveryID == "" {
			s.rememberTurnEnded(sessionID, false) // the first turn never began
		}
		if preAdmission != nil {
			preAdmission("error", err)
		}
		if cb := host.OnPromptCompleteCallback(); cb != nil {
			cb("error", err)
		}
		return
	}
	syntheticReqID, _ := json.Marshal("server-initiated-1")
	if input.queuedDeliveryID != "" {
		s.admitQueuedInitialPrompt(ctx, host, input, syntheticReqID, promptParams, observer, fingerprints...)
		return
	}

	// HandlePrompt blocks until the agent completes. The OnPromptComplete
	// callback fires automatically, reporting task status without publishing repository changes.
	// trustedSource=true: this is the SAM-built initial task prompt, the only
	// legitimate origin=system producer (the injected instructions block).
	accepted, ok := host.AcceptPrompt(ctx, syntheticReqID, promptParams, "server", true, "", observer)
	if !ok {
		// A prompt that holds the host (a wake message admitted first, running or not yet) owns the
		// chat's turn on record, and its own turn end clears it. Otherwise the first turn never began
		// and is not continued.
		host.UnlessPromptHeld(func() { s.rememberTurnEnded(sessionID, false) })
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
