package acp

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
)

// SelectAgent starts agentType on this host: it fetches credentials, installs the binary, starts
// the process and initializes the ACP session. ran reports whether this call ran the selection;
// err is the selection's failure (ErrAgentCredentialUnavailable when the control plane could not
// answer). ran false means it did not run: another selection of the same agent was already in
// progress (see WaitForAgentSelection), the agent already runs, ctx was cancelled, or the host is
// stopping or fenced. The host's status afterwards is then not this call's outcome, and err is nil
// unless ctx was cancelled.
func (h *SessionHost) SelectAgent(ctx context.Context, agentType string) (ran bool, err error) {
	return h.selectAgentRan(ctx, agentType, false, "", "")
}

// WaitForAgentSelection returns once no agent selection is in progress on this host, or when ctx
// or the host's lifecycle ends. The selection in progress may belong to anyone (a start, the
// browser, a restart resume, a restore), so a caller reads the host's status afterwards rather
// than assuming whose prompt follows.
func (h *SessionHost) WaitForAgentSelection(ctx context.Context) {
	h.mu.RLock()
	done, lifecycle := h.selectionDone, h.lifecycleContext()
	h.mu.RUnlock()
	if done == nil {
		return
	}
	select {
	case <-done:
	case <-ctx.Done():
	case <-lifecycle.Done():
	}
}

// RestoreAgent restores an exact prior ACP session. Unlike normal interactive
// selection, it never falls back to NewSession when LoadSession is unavailable
// or fails, because that would silently present a fork as a true resume.
func (h *SessionHost) RestoreAgent(ctx context.Context, agentType string, expectedSessionIDs ...string) error {
	h.mu.Lock()
	expected := h.capturePreviousAgentSelection().acpSessionID
	h.mu.Unlock()
	if len(expectedSessionIDs) > 0 {
		expected = expectedSessionIDs[0]
	}
	if expected == "" {
		return fmt.Errorf("restore requires a previous ACP session for the same agent type")
	}
	return h.selectAgent(ctx, agentType, true, expected, "")
}

func (h *SessionHost) selectAgent(ctx context.Context, agentType string, requireLoadSession bool, expectedSessionID, resumeAttemptID string) error {
	_, err := h.selectAgentRan(ctx, agentType, requireLoadSession, expectedSessionID, resumeAttemptID)
	return err
}

// selectAgentRan is selectAgent, also reporting whether this call began the selection.
func (h *SessionHost) selectAgentRan(ctx context.Context, agentType string, requireLoadSession bool, expectedSessionID, resumeAttemptID string) (bool, error) {
	if err := ctx.Err(); err != nil {
		return false, err
	}
	previous, started := h.beginAgentSelection(agentType, resumeAttemptID)
	if !started {
		return false, h.validateExistingAgentSelection(requireLoadSession, expectedSessionID)
	}
	return true, h.runAgentSelection(ctx, agentType, requireLoadSession, expectedSessionID, previous)
}

func (h *SessionHost) runAgentSelection(ctx context.Context, agentType string, requireLoadSession bool, expectedSessionID string, previous previousAgentSelection) error {

	// Release the in-progress guard once the selection resolves (success or
	// failure), so a later legitimate selection is not blocked as a duplicate.
	defer h.finishAgentSelection(agentType)

	h.broadcastAgentStatus(StatusStarting, agentType, "")
	// beginAgentSelection may have detached a prior ACP process and cleared its
	// harness work. Publish that inactive state before credential/install I/O so
	// a failed pre-attach selection cannot leave the prior lease fresh.
	h.reportActivity("recovering")
	h.reportLifecycle("info", "Agent selection started", map[string]interface{}{
		"agentType":            agentType,
		"previousAcpSessionID": previous.acpSessionID,
		"previousAgentType":    previous.agentType,
		"sessionId":            h.config.SessionID,
	})
	loadSessionID := h.resolveLoadSessionID(agentType, previous)
	if requireLoadSession && (loadSessionID == "" || loadSessionID != expectedSessionID) {
		err := fmt.Errorf("restore requires a previous ACP session for the same agent type")
		h.failAgentSelection(agentType, "agent_restore", "Saved agent context is unavailable", err)
		return err
	}

	cred, err := h.fetchAgentKey(ctx, agentType)
	if err != nil {
		message := "Agent connection could not be checked"
		if errors.Is(err, errAgentCredentialMissing) {
			message = "model_provider_credential_missing"
			err = errAgentCredentialMissing
		} else if !errors.Is(err, ErrAgentCredentialUnavailable) {
			err = errors.New("agent credential lookup failed")
		}
		h.failAgentSelection(agentType, "agent_key_fetch", message, err)
		return err
	}
	h.reportCredentialFetched(agentType, cred)

	info := getAgentCommandInfo(agentType, cred.credentialKind)
	selector, err := h.resolveCodexC2Selector(ctx, agentType)
	if err != nil {
		h.failAgentSelection(agentType, "agent_install", "Codex session runtime assets unavailable", err)
		return err
	}
	effectiveSelector, err := h.selectSessionCodexRuntime(agentType, selector)
	if err != nil {
		h.failAgentSelection(agentType, "agent_install", "Invalid Codex runtime selection", err)
		return err
	}
	info, err = selectCodexC2Candidate(info, agentType, effectiveSelector)
	if err != nil {
		h.failAgentSelection(agentType, "agent_install", "Invalid Codex staging candidate selection", err)
		return err
	}
	if err := h.ensureAgentInstalled(ctx, info); err != nil {
		h.failAgentSelection(agentType, "agent_install", fmt.Sprintf("Failed to install %s: %v", info.command, err), err)
		return err
	}
	h.reportLifecycle("info", "Agent binary verified/installed", map[string]interface{}{
		"agentType": agentType,
		"command":   info.command,
	})

	settings := h.loadAgentSettings(ctx, agentType)
	if err := h.startSelectedAgent(ctx, agentType, cred, settings, loadSessionID, requireLoadSession); err != nil {
		return err
	}
	// Only now that the ACP session is established do we consume the one-shot
	// reconnect/restore identity. A transient failure above leaves it intact so a
	// retry on the cached SessionHost can still LoadSession-resume (rule 49).
	h.consumePreviousSelectionOnSuccess()

	h.reportLifecycle("info", "Agent ready", map[string]interface{}{
		"agentType": agentType,
		"sessionId": h.config.SessionID,
	})
	h.reportEvent("info", "agent.ready", fmt.Sprintf("Agent %s is ready", agentType), map[string]interface{}{
		"agentType": agentType,
	})
	h.broadcastAgentStatus(StatusReady, agentType, "")
	return nil
}

// A duplicate selection succeeds only when strict restoration already reached its exact context.
func (h *SessionHost) validateExistingAgentSelection(requireLoadSession bool, expectedSessionID string) error {
	if !requireLoadSession {
		return nil
	}
	h.mu.Lock()
	ready := h.status == HostReady && string(h.sessionID) == expectedSessionID && h.lifecycleContext().Err() == nil
	h.mu.Unlock()
	if !ready {
		return fmt.Errorf("exact agent session restore is still in progress")
	}
	return nil
}

type previousAgentSelection struct {
	acpSessionID string
	agentType    string
}

func (h *SessionHost) beginAgentSelection(agentType, resumeAttemptID string) (previousAgentSelection, bool) {
	h.mu.Lock()
	defer h.mu.Unlock()

	if h.preservationFenced || h.status == HostStopped || h.lifecycleContext().Err() != nil {
		return previousAgentSelection{}, false
	}
	slog.Info("SessionHost: agent selection requested", "sessionID", h.config.SessionID, "agentType", agentType)
	if h.agentType == agentType && h.process != nil && (h.status == HostReady || h.status == HostStarting) {
		slog.Info("SessionHost: agent already running/starting with requested type, skipping restart",
			"sessionID", h.config.SessionID, "agentType", agentType, "status", h.status)
		return previousAgentSelection{}, false
	}
	if h.agentType == agentType && h.selectionsByType[agentType] > 0 {
		// A concurrent selection for the same agent is mid-flight. Its
		// credential-fetch/install runs outside h.mu, so h.process is still nil
		// and the guard above does not catch it. Treat this as an idempotent
		// duplicate rather than spawning a second process for one session.
		// The count is per type: a selection of this type that already failed
		// while another type's selection still runs does not block a retry.
		slog.Info("SessionHost: agent selection already in progress, skipping duplicate",
			"sessionID", h.config.SessionID, "agentType", agentType, "status", h.status)
		return previousAgentSelection{}, false
	}

	previous := h.capturePreviousAgentSelection()
	// This attempt can fail during credential/install I/O before startAgent.
	// Never attribute that failure to a previous attempt's state diagnosis.
	h.stateFailure.Store(nil)
	if h.process != nil {
		h.stopCurrentAgentLocked()
	}
	h.agentType = agentType
	h.setStatusLocked(HostStarting)
	h.statusErr = ""
	h.selectionInProgress = true
	if h.selectionDone == nil {
		h.selectionDone = make(chan struct{})
	}
	h.selectionsRunning++
	if h.selectionsByType == nil {
		h.selectionsByType = make(map[string]int)
	}
	h.selectionsByType[agentType]++
	h.resumeAttemptID = resumeAttemptID
	h.resetStderrBuffer()
	return previous, true
}

// capturePreviousAgentSelection reads the reconnect/restore identity to attempt
// LoadSession with. It intentionally does NOT clear h.config.Previous* — that is
// deferred to consumePreviousSelectionOnSuccess so a transient failure before
// establishACPSession leaves the identity intact for a retry (rule 49). Must
// hold h.mu.
func (h *SessionHost) capturePreviousAgentSelection() previousAgentSelection {
	previous := previousAgentSelection{agentType: h.agentType}
	if h.sessionID != "" {
		previous.acpSessionID = string(h.sessionID)
	}
	if previous.acpSessionID == "" && h.config.PreviousAcpSessionID != "" {
		previous.acpSessionID = h.config.PreviousAcpSessionID
	}
	if previous.agentType == "" && h.config.PreviousAgentType != "" {
		previous.agentType = h.config.PreviousAgentType
	}
	return previous
}

// finishAgentSelection releases the in-progress guard beginAgentSelection set for agentType.
func (h *SessionHost) finishAgentSelection(agentType string) {
	h.mu.Lock()
	if h.selectionsByType[agentType] <= 1 {
		delete(h.selectionsByType, agentType)
	} else {
		h.selectionsByType[agentType]--
	}
	h.selectionsRunning--
	if h.selectionsRunning <= 0 {
		h.selectionsRunning = 0
		h.selectionInProgress = false
		if h.selectionDone != nil {
			close(h.selectionDone)
			h.selectionDone = nil
		}
	}
	h.mu.Unlock()
}

// consumePreviousSelectionOnSuccess clears the one-shot reconnect/restore
// identity after a selection fully succeeds. Clearing is deferred to here (not
// capture time) so a transient pre-establishACPSession failure does not
// permanently strip the restore identity from a cached SessionHost — a retry
// must still be able to LoadSession-resume (rule 49).
func (h *SessionHost) consumePreviousSelectionOnSuccess() {
	h.mu.Lock()
	h.config.PreviousAcpSessionID = ""
	h.config.PreviousAgentType = ""
	h.mu.Unlock()
}

func (h *SessionHost) resetStderrBuffer() {
	h.stderrMu.Lock()
	h.stderrBuf.Reset()
	h.stderrMu.Unlock()
}

func (h *SessionHost) failAgentSelection(agentType, source, message string, err error) {
	h.mu.Lock()
	if h.status == HostStopped || h.lifecycleContext().Err() != nil {
		h.mu.Unlock()
		return
	}
	h.setStatusLocked(HostError)
	h.statusErr = message
	h.mu.Unlock()
	slog.Error("Agent selection failed", "source", source, "error", err)
	detail := ""
	if err != nil {
		detail = err.Error()
	}
	h.reportAgentError(agentType, source, message, detail)
	h.publishSelectionFailure(agentType, message)
}

func (h *SessionHost) reportCredentialFetched(agentType string, cred *agentCredential) {
	hasInferenceConfig := cred.inferenceConfig != nil
	inferenceModel, inferenceBaseURL, inferenceAPIKeySource := "", "", ""
	if hasInferenceConfig {
		inferenceModel = cred.inferenceConfig.Model
		inferenceBaseURL = cred.inferenceConfig.BaseURL
		inferenceAPIKeySource = cred.inferenceConfig.APIKeySource
	}
	context := map[string]interface{}{
		"agentType":             agentType,
		"credentialKind":        cred.credentialKind,
		"hasInferenceConfig":    hasInferenceConfig,
		"inferenceModel":        inferenceModel,
		"inferenceBaseURL":      inferenceBaseURL,
		"inferenceAPIKeySource": inferenceAPIKeySource,
	}
	h.reportLifecycle("info", "Agent credential fetched", context)
	slog.Debug("Agent credential details",
		"agentType", agentType, "credentialKind", cred.credentialKind,
		"hasInferenceConfig", hasInferenceConfig, "inferenceModel", inferenceModel,
		"inferenceBaseURL", inferenceBaseURL, "inferenceAPIKeySource", inferenceAPIKeySource,
		"credentialLen", len(cred.credential), "workspaceId", h.config.WorkspaceID)
}

func (h *SessionHost) loadAgentSettings(ctx context.Context, agentType string) *agentSettingsPayload {
	if h.config.SettingsResolved {
		return &agentSettingsPayload{Model: h.config.ModelOverride, Effort: h.config.EffortOverride,
			PermissionMode: h.config.PermissionModeOverride, OpencodeProvider: h.config.OpencodeProviderOverride,
			OpencodeBaseURL: h.config.OpencodeBaseURLOverride}
	}
	settings := h.fetchAgentSettings(ctx, agentType)
	if settings == nil {
		slog.Info("No agent settings found, using defaults", "agentType", agentType, "workspaceId", h.config.WorkspaceID)
		return h.applyProfileOverrides(nil)
	}
	slog.Info("Agent settings loaded",
		"model", settings.Model, "permissionMode", settings.PermissionMode, "effort", settings.Effort,
		"opencodeProvider", settings.OpencodeProvider, "opencodeBaseURL", settings.OpencodeBaseURL,
		"agentType", agentType, "workspaceId", h.config.WorkspaceID)
	return h.applyProfileOverrides(settings)
}

func (h *SessionHost) applyProfileOverrides(settings *agentSettingsPayload) *agentSettingsPayload {
	if h.config.ModelOverride == "" && h.config.PermissionModeOverride == "" &&
		h.config.EffortOverride == "" && h.config.OpencodeProviderOverride == "" && h.config.OpencodeBaseURLOverride == "" {
		return settings
	}
	if settings == nil {
		settings = &agentSettingsPayload{}
	}
	if h.config.ModelOverride != "" {
		settings.Model = h.config.ModelOverride
		slog.Info("Agent model overridden by profile", "model", h.config.ModelOverride)
	}
	if h.config.PermissionModeOverride != "" {
		settings.PermissionMode = h.config.PermissionModeOverride
		slog.Info("Agent permission mode overridden by profile", "permissionMode", h.config.PermissionModeOverride)
	}
	if h.config.EffortOverride != "" {
		settings.Effort = h.config.EffortOverride
		slog.Info("Agent effort overridden by profile", "effort", h.config.EffortOverride)
	}
	if h.config.OpencodeProviderOverride != "" {
		settings.OpencodeProvider = h.config.OpencodeProviderOverride
		slog.Info("OpenCode provider overridden by profile", "provider", h.config.OpencodeProviderOverride)
	}
	if h.config.OpencodeBaseURLOverride != "" {
		settings.OpencodeBaseURL = h.config.OpencodeBaseURLOverride
		slog.Info("OpenCode base URL overridden by profile", "baseUrl", h.config.OpencodeBaseURLOverride)
	}
	return settings
}

func (h *SessionHost) resolveLoadSessionID(agentType string, previous previousAgentSelection) string {
	if previous.acpSessionID == "" {
		return ""
	}
	if previous.agentType == agentType {
		slog.Info("ACP: will attempt LoadSession", "sessionID", previous.acpSessionID)
		h.reportLifecycle("info", "LoadSession will be attempted", map[string]interface{}{
			"agentType":            agentType,
			"previousAcpSessionID": previous.acpSessionID,
		})
		return previous.acpSessionID
	}
	slog.Info("ACP: skipping LoadSession, agent type mismatch", "previousAgentType", previous.agentType, "requestedAgentType", agentType)
	h.reportLifecycle("info", "LoadSession skipped: agent type mismatch", map[string]interface{}{
		"previousAgentType": previous.agentType,
		"requestedAgent":    agentType,
	})
	return ""
}

func (h *SessionHost) startSelectedAgent(ctx context.Context, agentType string, cred *agentCredential, settings *agentSettingsPayload, loadSessionID string, requireLoadSession bool) error {
	h.mu.Lock()
	// Selection performs credential/install I/O without h.mu. Stop can finish
	// in that gap; never attach a new process to its detached host afterwards.
	if h.status == HostStopped || h.lifecycleContext().Err() != nil {
		h.mu.Unlock()
		return context.Canceled
	}
	var err error
	if requireLoadSession {
		err = h.startAgentForCrashRecovery(ctx, agentType, cred, settings, loadSessionID)
	} else {
		err = h.startAgent(ctx, agentType, cred, settings, loadSessionID)
	}
	if err != nil {
		message := err.Error()
		// establishACPSession can fail AFTER the agent process spawned (e.g.
		// LoadSession rejected while the process is still alive). Stop it here so
		// a failed restore/selection does not leak an orphaned agent binary.
		// stopCurrentAgentLocked clears h.process, so the already-running
		// monitorProcessExit goroutine sees a replaced process and skips restart
		// once it re-acquires h.mu.
		h.stopCurrentAgentLocked()
		h.setStatusLocked(HostError)
		h.statusErr = message
		h.mu.Unlock()
		slog.Error("Agent start failed", "error", err)
		h.reportAgentError(agentType, "agent_start", message, "")
		h.publishSelectionFailure(agentType, message)
		return err
	}
	h.setStatusLocked(HostReady)
	h.statusErr = ""
	h.mu.Unlock()
	return nil
}

// FenceFailedStartupForPreservation prevents an already queued viewer selection
// from launching after the server drains its connection. Active work is refused.
func (h *SessionHost) FenceFailedStartupForPreservation() error {
	if !h.mu.TryLock() {
		return errors.New("agent lifecycle is busy; startup preservation cannot quiesce")
	}
	defer h.mu.Unlock()
	if h.selectionInProgress || h.process != nil || (h.status != HostError && h.status != HostIdle && h.status != HostStopped) {
		return errors.New("agent work is still active; startup preservation cannot quiesce")
	}
	h.preservationFenced = true
	return nil
}
