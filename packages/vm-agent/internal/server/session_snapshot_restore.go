package server

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strings"

	"github.com/workspace/vm-agent/internal/acp"
)

// restoredSnapshotParts records which saved files a restore brought back. A part is true only once its
// step finished, including when the save held nothing for it. The control plane reads it from a degraded response
// (parseRestoredParts in apps/api/src/services/session-kept-saves.ts) to decide whether to keep the
// save and what to tell the person; without it, it assumes files may be missing.
type restoredSnapshotParts struct {
	Home       bool `json:"home"`
	Repository bool `json:"repository"`
}

func (s *Server) handleRestoreAgentSession(w http.ResponseWriter, r *http.Request) {
	input, ok := s.sessionSnapshotHandlerInput(w, r, true)
	if !ok {
		return
	}
	result, err := s.runSessionRestore(r.Context(), input, func(ctx context.Context) map[string]interface{} {
		var parts restoredSnapshotParts
		result, restoreErr := s.restoreSessionSnapshot(ctx, &parts, input.runtime, input.sessionID, input.chatSessionID, input.agentType, input.callbackToken)
		if restoreErr != nil {
			if errors.Is(restoreErr, acp.ErrAgentCredentialUnavailable) {
				// The files and saved ACP identity are still valid. Keep this completed
				// attempt/fence cached: another HTTP request must neither reapply HOME/WIP
				// over live files nor downgrade the saved conversation to NewSession.
				return map[string]interface{}{"status": "temporary_failure", "reason": "agent_credential_unavailable"}
			}
			_ = s.reportSnapshotRestoreResult(context.Background(), input.workspaceID, input.chatSessionID, "degraded", restoreErr.Error(), input.callbackToken)
			s.prepareFreshSessionAfterDegradedRestore(input.workspaceID, input.sessionID, restoreErr)
			return map[string]interface{}{"status": "degraded", "message": degradedRestoreMessage(parts), "restoredParts": parts}
		}
		return result
	})
	if err != nil {
		writeError(w, http.StatusConflict, err.Error())
		return
	}
	if result["status"] == "temporary_failure" {
		writeJSON(w, http.StatusServiceUnavailable, result)
		return
	}
	writeJSON(w, http.StatusOK, result)
}

func degradedRestoreMessage(parts restoredSnapshotParts) string {
	if parts.Home && parts.Repository {
		return "The saved workspace was restored, but the agent context could not be resumed."
	}
	return "The saved workspace could not be fully restored."
}

func (s *Server) prepareFreshSessionAfterDegradedRestore(workspaceID, sessionID string, restoreErr error) {
	hostKey := workspaceID + ":" + sessionID
	s.sessionHostMu.Lock()
	if s.isEvictionFinalizing(workspaceID) {
		s.sessionHostMu.Unlock()
		return // The eviction retains ownership; do not replace or stop its host.
	}
	taken := s.takeSessionHostsLocked(func(key string) bool { return key == hostKey })
	s.sessionHostMu.Unlock()
	for _, host := range taken {
		host.Stop()
		s.stoppedSessionHost(host)
	}

	if _, err := s.agentSessions.PrepareDegradedRestoreFallback(workspaceID, sessionID); err != nil {
		slog.Warn("Failed to prepare agent session for degraded snapshot fresh fallback",
			"workspace", workspaceID, "session", sessionID, "error", err)
	}
	if s.store != nil {
		if err := s.store.UpdateTabAcpSessionID(sessionID, ""); err != nil {
			slog.Warn("Failed to clear persisted tab ACP session identity after degraded snapshot restore",
				"workspace", workspaceID, "session", sessionID, "error", err)
		}
	}
	s.appendNodeEvent(workspaceID, "warn", "session_snapshot.restore_degraded_fresh_fallback", "Snapshot restore degraded; next start will create a fresh agent context", map[string]interface{}{
		"sessionId": sessionID,
		"error":     restoreErr.Error(),
	})
}

func (s *Server) restoreSessionSnapshot(ctx context.Context, parts *restoredSnapshotParts, runtime *WorkspaceRuntime, sessionID, chatSessionID, agentType, callbackToken string) (result map[string]interface{}, resultErr error) {
	ctx, timings := startLifecycleTimings(ctx, "metadata")
	defer func() { s.finishLifecycleTimings(timings, "wake", runtime.ID, chatSessionID, callbackToken, resultErr) }()
	restore, err := s.fetchSnapshotRestore(ctx, runtime.ID, chatSessionID, callbackToken)
	if err != nil {
		return nil, err
	}
	if !restore.Available {
		_ = s.reportSnapshotRestoreResult(ctx, runtime.ID, chatSessionID, "missing", restore.Reason, callbackToken)
		return map[string]interface{}{"status": "transcript-replay", "reason": restore.Reason}, nil
	}
	if restore.Manifest != nil && restore.Manifest.HarnessResumeMode != "" {
		if _, _, _, err := snapshotHarnessRestoreIdentity(restore.Manifest, sessionID, agentType); err != nil {
			return nil, err
		}
		if restore.Download.Home == "" || (restore.Manifest.Artifacts["wip"].SizeBytes > 0) != (restore.Download.WIP != "") {
			return nil, fmt.Errorf("fresh-harness snapshot download inventory is incomplete")
		}
	}
	gitState, err := snapshotRestoreGitState(restore)
	if err != nil {
		_ = s.reportSnapshotRestoreResult(ctx, runtime.ID, chatSessionID, "git_failed", err.Error(), callbackToken)
		return nil, err
	}
	idleTimeout := choosePositiveDurationMs(restore.Config.TransferIdleTimeoutMs, defaultSnapshotTransferIdleTimeout)
	totalBudget := snapshotRestoreTotalBudget(restore)
	homeLimits := snapshotRestoreHomeLimits(restore, totalBudget)
	// A freshly launched VM has no devcontainer to restore into. Provision the
	// repository and container first; credential-bearing HOME paths are excluded
	// from snapshots, so fresh control-plane credential injection remains
	// authoritative even though the safe HOME archive is applied afterward.
	nextLifecyclePhase(ctx, "workspace")
	var provisionErr error
	if s.config.IsStandaloneMode() {
		provisionErr = s.prepareStandaloneWorkspaceRuntime(ctx, runtime)
	} else {
		_, provisionErr = s.provisionWorkspaceRuntimeWithLifecycleLockHeld(ctx, runtime, timings)
	}
	if provisionErr != nil {
		_ = s.reportSnapshotRestoreResult(ctx, runtime.ID, chatSessionID, "fresh_injection_failed", provisionErr.Error(), callbackToken)
		return nil, provisionErr
	}
	nextLifecyclePhase(ctx, "home_restore")
	filesKept := s.config.IsStandaloneMode() && s.config.WorkspaceFilesKept
	unpackHere := s.config.IsStandaloneMode() && !filesKept
	var validateRestoredGitState func() error
	attachmentsLost := false
	if unpackHere && restore.Download.Home != "" {
		var err error
		if attachmentsLost, err = onlyAttachedFilesLost(s.downloadAndExtractSessionStateTar(ctx, restore.Download.Home, callbackToken, idleTimeout, homeLimits)); err != nil {
			_ = s.reportSnapshotRestoreResult(ctx, runtime.ID, chatSessionID, "home_failed", err.Error(), callbackToken)
			return nil, err
		}
		// The chat may have slept on another machine, whose Git settings are now in the home folder.
		if s.config.GitCredentialHelperPath != "" {
			useStandaloneGitCredentialHelper(s.config.GitCredentialHelperPath)
		}
		configureStandaloneGitIdentity(ctx, runtime)
	}
	parts.Home = s.config.IsStandaloneMode()
	nextLifecyclePhase(ctx, "git_restore")
	if unpackHere && restore.Download.WIP == "" {
		workDir := standaloneWorkspaceWorkDir(runtime, s.config.WorkspaceDir, s.config.ContainerWorkDir)
		if err := restoreStandaloneSnapshotGitState(ctx, workDir, gitState); err != nil {
			_ = s.reportSnapshotRestoreResult(ctx, runtime.ID, chatSessionID, "git_failed", err.Error(), callbackToken)
			return nil, err
		}
	}
	if unpackHere && restore.Download.WIP != "" {
		workDir := standaloneWorkspaceWorkDir(runtime, s.config.WorkspaceDir, s.config.ContainerWorkDir)
		if err := s.downloadAndRestoreWIPWithGitState(ctx, restore.Download.WIP, callbackToken, idleTimeout, workDir, gitState); err != nil {
			_ = s.reportSnapshotRestoreResult(ctx, runtime.ID, chatSessionID, "wip_failed", err.Error(), callbackToken)
			return nil, err
		}
	}
	if unpackHere {
		workDir := standaloneWorkspaceWorkDir(runtime, s.config.WorkspaceDir, s.config.ContainerWorkDir)
		validateRestoredGitState = func() error {
			return validateStandaloneSnapshotGitState(ctx, workDir, gitState)
		}
		if err := validateStandaloneSnapshotGitState(ctx, workDir, gitState); err != nil {
			_ = s.reportSnapshotRestoreResult(ctx, runtime.ID, chatSessionID, "git_mismatch", err.Error(), callbackToken)
			return nil, err
		}
	}
	if !s.config.IsStandaloneMode() {
		target, targetErr := s.resolveContainerSnapshotTarget(ctx, runtime)
		if targetErr != nil {
			return nil, targetErr
		}
		nextLifecyclePhase(ctx, "home_restore")
		if restore.Download.Home != "" {
			var err error
			if attachmentsLost, err = onlyAttachedFilesLost(s.downloadAndExtractContainerHome(ctx, target, restore.Download.Home, callbackToken, idleTimeout, homeLimits)); err != nil {
				_ = s.reportSnapshotRestoreResult(ctx, runtime.ID, chatSessionID, "home_failed", err.Error(), callbackToken)
				return nil, err
			}
		}
		parts.Home = true
		nextLifecyclePhase(ctx, "git_restore")
		gitCommand := func(ctx context.Context, env []string, args ...string) (string, error) {
			return s.containerGit(ctx, target, env, args...)
		}
		validateRestoredGitState = func() error {
			return validateSnapshotGitState(ctx, gitCommand, gitState)
		}
		if restore.Download.WIP == "" {
			if err := restoreSnapshotGitState(ctx, gitCommand, gitState); err != nil {
				_ = s.reportSnapshotRestoreResult(ctx, runtime.ID, chatSessionID, "git_failed", err.Error(), callbackToken)
				return nil, err
			}
		} else {
			if err := s.downloadAndRestoreContainerWIPWithGitState(ctx, target, restore.Download.WIP, callbackToken, idleTimeout, totalBudget, gitState); err != nil {
				_ = s.reportSnapshotRestoreResult(ctx, runtime.ID, chatSessionID, "wip_failed", err.Error(), callbackToken)
				return nil, err
			}
		}
		if err := validateSnapshotGitState(ctx, gitCommand, gitState); err != nil {
			_ = s.reportSnapshotRestoreResult(ctx, runtime.ID, chatSessionID, "git_mismatch", err.Error(), callbackToken)
			return nil, err
		}
	}

	parts.Repository = true
	nextLifecyclePhase(ctx, "agent_restore")
	acpSessionID, savedAgentType, freshHarness, identityErr := snapshotHarnessRestoreIdentity(restore.Manifest, sessionID, agentType)
	if identityErr != nil {
		return nil, identityErr
	}
	// Prime the per-workspace message reporter before the agent starts.
	if err := s.primeRestoredMessageReporter(runtime, chatSessionID); err != nil {
		return nil, fmt.Errorf("preserve restored message reporter: %w", err)
	}
	if _, _, createErr := s.agentSessions.Create(runtime.ID, sessionID, "Restored session", "restore:"+sessionID); createErr != nil {
		if _, exists := s.agentSessions.Get(runtime.ID, sessionID); !exists {
			return nil, fmt.Errorf("recreate restored agent session: %w", createErr)
		}
	}
	if updateErr := s.agentSessions.UpdateAcpSessionID(runtime.ID, sessionID, acpSessionID, savedAgentType); updateErr != nil {
		return nil, fmt.Errorf("hydrate restored agent session: %w", updateErr)
	}
	session, exists := s.agentSessions.Get(runtime.ID, sessionID)
	if !exists {
		return nil, fmt.Errorf("restored agent session is unavailable")
	}
	hostKey := runtime.ID + ":" + sessionID
	host := s.getOrCreateSessionHostForRestore(ctx, hostKey, runtime.ID, sessionID, session, runtime, sessionHostCreationOptions{restoreOwner: true})
	if host == nil {
		return nil, fmt.Errorf("resume saved agent context: workspace session admission is fenced")
	}
	if freshHarness {
		if _, restoreErr := host.SelectAgent(ctx, savedAgentType); restoreErr != nil {
			return nil, fmt.Errorf("start restored agent context: %w", restoreErr)
		}
	} else if restoreErr := host.RestoreAgent(ctx, savedAgentType); restoreErr != nil {
		return nil, fmt.Errorf("resume saved agent context: %w", restoreErr)
	}
	if host.Status() != acp.HostReady {
		return nil, fmt.Errorf("restored agent failed to become ready: %s", host.Status())
	}
	if freshHarness {
		started, exists := s.agentSessions.Get(runtime.ID, sessionID)
		if !exists || strings.TrimSpace(started.AcpSessionID) == "" || started.AgentType != savedAgentType {
			return nil, fmt.Errorf("fresh restored agent has no durable session identity")
		}
	}
	if note := snapshotLeftOutNote(restore.Manifest, attachmentsLost); note != "" && !filesKept {
		host.SetNextPromptNote(note)
	}
	nextLifecyclePhase(ctx, "verify")
	if err := s.reportRestoredSnapshotIfGitStateMatches(ctx, runtime.ID, chatSessionID, callbackToken, validateRestoredGitState); err != nil {
		parts.Repository = false
		return nil, err
	}
	if filesKept { // nothing the backup left out is missing
		return map[string]interface{}{"status": "restored", "degradation": "none"}, nil
	}
	return map[string]interface{}{"status": "restored", "degradation": restore.Degradation}, nil
}

func (s *Server) reportRestoredSnapshotIfGitStateMatches(ctx context.Context, workspaceID, chatSessionID, callbackToken string, validateGitState func() error) error {
	if validateGitState != nil {
		if err := validateGitState(); err != nil {
			_ = s.reportSnapshotRestoreResult(ctx, workspaceID, chatSessionID, "git_mismatch", err.Error(), callbackToken)
			return err
		}
	}
	_ = s.reportSnapshotRestoreResult(ctx, workspaceID, chatSessionID, "restored", "", callbackToken)
	return nil
}

func snapshotRestoreGitState(restore *snapshotRestoreResponse) (snapshotGitState, error) {
	state := snapshotGitState{BaseCommit: strings.TrimSpace(restore.BaseCommit)}
	if restore.Manifest == nil {
		return state, nil
	}
	manifestCommit := strings.TrimSpace(restore.Manifest.BaseCommit)
	if state.BaseCommit == "" {
		state.BaseCommit = manifestCommit
	} else if manifestCommit != "" && manifestCommit != state.BaseCommit {
		return snapshotGitState{}, fmt.Errorf("snapshot Git metadata mismatch: response BaseCommit %s differs from manifest BaseCommit %s", state.BaseCommit, manifestCommit)
	}
	state.Git = restore.Manifest.Git
	if state.Git != nil && state.BaseCommit == "" {
		return snapshotGitState{}, fmt.Errorf("snapshot Git metadata is present without a saved BaseCommit")
	}
	return state, nil
}

func snapshotHarnessResumeIdentity(manifest *snapshotManifest, sessionID, requestedAgentType string) (string, string, error) {
	if manifest == nil {
		return "", "", fmt.Errorf("snapshot manifest is unavailable")
	}
	if manifest.Artifacts == nil {
		return "", "", fmt.Errorf("snapshot does not contain restored home state")
	}
	if _, ok := manifest.Artifacts["home"]; !ok {
		return "", "", fmt.Errorf("snapshot does not contain restored home state")
	}
	// AgentSessionID is the old control-plane routing identity. A VM wake creates
	// a replacement routing row, while AcpSessionID remains the authoritative
	// harness identity that must be loaded. Chat/workspace ownership is validated
	// by the authenticated snapshot endpoints before this point.
	acpSessionID := strings.TrimSpace(manifest.AcpSessionID)
	savedAgentType := strings.TrimSpace(manifest.AgentType)
	if acpSessionID == "" || savedAgentType == "" {
		return "", "", fmt.Errorf("snapshot does not contain resumable agent context")
	}
	requestedAgentType = strings.TrimSpace(requestedAgentType)
	if requestedAgentType == "" {
		return "", "", fmt.Errorf("agent type is required to restore a standalone session")
	}
	if requestedAgentType != savedAgentType {
		return "", "", fmt.Errorf("snapshot agent type does not match requested agent")
	}
	return acpSessionID, savedAgentType, nil
}

func snapshotHarnessRestoreIdentity(manifest *snapshotManifest, sessionID, requestedAgentType string) (string, string, bool, error) {
	if manifest == nil || manifest.HarnessResumeMode == "" {
		id, agent, err := snapshotHarnessResumeIdentity(manifest, sessionID, requestedAgentType)
		return id, agent, false, err
	}
	if manifest.HarnessResumeMode != "fresh" || !completeFreshHarnessSnapshot(manifest) || manifest.AgentType != requestedAgentType {
		return "", "", false, fmt.Errorf("snapshot does not contain a complete fresh-harness recovery point")
	}
	return "", manifest.AgentType, true, nil
}

// primeRestoredMessageReporter ensures the per-workspace message reporter exists
// and is bound to the restored chat session before the agent starts producing
// output. handleCreateAgentSession does this on the normal path; the restore
// path must replicate it or the restored agent's replies are never enqueued and
// are silently dropped after a wake.
func (s *Server) primeRestoredMessageReporter(runtime *WorkspaceRuntime, chatSessionID string) error {
	if runtime == nil {
		return nil
	}
	chatSessionID = strings.TrimSpace(chatSessionID)
	// Only the boot workspace may borrow the node's project; any other workspace
	// would bind the reporter, and the runtime below, to another session's project.
	projectID := s.workspaceSAMIdentity(runtime.ID, runtime, nil).ProjectID
	if projectID == "" || chatSessionID == "" {
		// Without a project + chat session the reporter cannot be created, so
		// the restored agent's output would be silently dropped. Log loudly so
		// this failure mode is diagnosable instead of invisible.
		slog.Warn("Restored session message reporter not primed: missing project or chat session",
			"workspaceId", runtime.ID, "hasProjectID", projectID != "", "hasChatSessionID", chatSessionID != "")
		return nil
	}
	var updated *WorkspaceRuntime
	s.workspaceMu.Lock()
	if rt, ok := s.workspaces[runtime.ID]; ok {
		if strings.TrimSpace(rt.ProjectID) == "" {
			rt.ProjectID = projectID
		}
		if strings.TrimSpace(rt.ChatSessionID) == "" {
			rt.ChatSessionID = chatSessionID
		}
		rt.UpdatedAt = nowUTC()
		copy := *rt
		updated = &copy
	}
	s.workspaceMu.Unlock()
	if updated != nil && updated.Repository != "" {
		s.persistWorkspaceMetadata(updated)
	}
	if reporter := s.getOrCreateReporter(runtime.ID, projectID, chatSessionID); reporter != nil {
		return s.switchMessageReporterSession(runtime.ID, reporter, chatSessionID)
	}
	return fmt.Errorf("message reporter unavailable")
}

// snapshotRestoreTotalBudget is the largest download a wake accepts. The control plane sends the
// stored size of the save when that is above today's limit; the agent's own fallback applies only
// when it sends nothing.
func snapshotRestoreTotalBudget(restore *snapshotRestoreResponse) int64 {
	return choosePositiveInt64(restore.Config.TotalBudgetBytes, defaultSnapshotTotalBudgetBytes)
}
