package server

import (
	"context"
	"errors"
	"log/slog"
	"strings"

	"github.com/workspace/vm-agent/internal/bootstrap"
)

func (s *Server) startWorkspaceProvision(
	runtime *WorkspaceRuntime,
	provisionRuntime WorkspaceRuntime,
	failureType string,
	failureMessage string,
	successType string,
	successMessage string,
	detail map[string]interface{},
	credentialGenerationRotated bool, // restart/rebuild delivered a new callback generation's token
) {
	go func() {
		if credentialGenerationRotated {
			// Before anything else, so no provisioning step or agent keeps running
			// with the previous generation's revoked credentials. The new callback
			// token already reached every SessionHost during the claim
			// (propagateWorkspaceCallbackToken). First exchange the sessions'
			// sam-mcp tokens (bounded by its own budget) and hand them to the
			// hosts, then restart each host's running agent process in place so
			// the replacement starts with both. The hosts stay registered: the
			// control plane's task-liveness probe fails a task whose agent host
			// is stopped (task_agent_host_stopped).
			s.rotateWorkspaceSamMcpTokens(provisionRuntime.ID, provisionRuntime.CallbackToken)
			s.restartSessionAgentsForWorkspace(provisionRuntime.ID)
		}
		if s.provisionBuildsDevcontainer(provisionRuntime) {
			s.acquireBuildSlot(provisionRuntime.ID)
			defer s.releaseBuildSlot(provisionRuntime.ID)
		} else {
			slog.Info("Workspace provisioning skips the build slot: it builds no devcontainer image", "workspace", provisionRuntime.ID)
		}
		// Fires for every setup, slotted or not: it stamps workspaces.build_started_at,
		// which ends the control plane's queue-wait budget for this attempt.
		go s.notifyWorkspaceBuildStarted(provisionRuntime)

		defer func() {
			if runtime == nil {
				return
			}
			s.workspaceMu.Lock()
			runtime.ProvisioningActive = false
			s.workspaceMu.Unlock()
		}()

		recoveryMode, err := s.provisionWorkspaceRuntime(context.Background(), &provisionRuntime)
		s.applyProvisionedContainerUser(provisionRuntime.ID, provisionRuntime.ContainerUser)

		// Mark the boot log broadcaster as complete and schedule cleanup.
		// This notifies connected WebSocket clients that provisioning is done.
		if broadcaster := s.bootLogBroadcasters.Get(provisionRuntime.ID); broadcaster != nil {
			broadcaster.MarkComplete()
		}

		if err != nil {
			// Check if the workspace actually provisioned fine but only the
			// control-plane callback failed (transient network issue).
			var cbErr *bootstrap.CallbackError
			if errors.As(err, &cbErr) {
				// Workspace is functional — transition to the ready state and
				// mark the callback as pending so the heartbeat loop retries it.
				nextStatus := cbErr.Status
				if nextStatus == "" {
					nextStatus = "running"
				}
				s.casWorkspaceStatus(provisionRuntime.ID, []string{"creating"}, nextStatus)
				s.markReadyCallbackPending(provisionRuntime.ID, nextStatus)

				slog.Warn("Workspace ready but callback failed — will retry on next heartbeat",
					"workspace", provisionRuntime.ID,
					"status", nextStatus,
					"callbackError", cbErr.Err,
				)

				successDetail := make(map[string]interface{}, len(detail)+2)
				for key, value := range detail {
					successDetail[key] = value
				}
				successDetail["callbackPending"] = true
				if nextStatus == "recovery" {
					successDetail["recoveryMode"] = true
				}
				s.appendNodeEvent(provisionRuntime.ID, "warn", successType, successMessage+" (callback pending)", successDetail)

				// Start port scanner — workspace is functional
				s.StartPortScanner(provisionRuntime.ID)
				return
			}

			// Real provisioning failure.
			// CAS: only transition to error if still in "creating" state.
			// If the workspace was stopped/deleted while provisioning, skip.
			s.casWorkspaceStatus(provisionRuntime.ID, []string{"creating"}, "error")

			// Enrich timeout errors with resource diagnostics so the user
			// knows whether the VM was under-resourced.
			errorMsg, diag := s.buildTimeoutDiagnostics(err)

			callbackToken := s.callbackTokenForWorkspace(provisionRuntime.ID)
			if callbackToken != "" {
				if callbackErr := s.notifyWorkspaceProvisioningFailed(context.Background(), provisionRuntime.ID, callbackToken, errorMsg); callbackErr != nil {
					slog.Error("Provisioning-failed callback error", "workspace", provisionRuntime.ID, "error", callbackErr)
				}
			}

			failureDetail := make(map[string]interface{}, len(detail)+2)
			for key, value := range detail {
				failureDetail[key] = value
			}
			failureDetail["error"] = errorMsg
			if diag != nil {
				failureDetail["resourceDiagnostics"] = diag
			}

			s.appendNodeEvent(provisionRuntime.ID, "error", failureType, failureMessage, failureDetail)
			return
		}

		nextStatus := "running"
		if recoveryMode {
			nextStatus = "recovery"
		}

		// CAS: only transition to a ready state if still in "creating" state.
		// Prevents overwriting "stopped" if user stopped workspace during provisioning.
		if !s.casWorkspaceStatus(provisionRuntime.ID, []string{"creating"}, nextStatus) {
			slog.Warn("Provisioning completed but status already changed from creating, skipping transition", "workspace", provisionRuntime.ID, "targetStatus", nextStatus)
			return
		}

		successDetail := make(map[string]interface{}, len(detail)+1)
		for key, value := range detail {
			successDetail[key] = value
		}
		if recoveryMode {
			successDetail["devcontainerFallback"] = true
			successDetail["recoveryMode"] = true
		}

		s.appendNodeEvent(provisionRuntime.ID, "info", successType, successMessage, successDetail)

		// Start port scanner for the newly provisioned workspace.
		// This is the dynamic-workspace counterpart to the boot-time scanner
		// started in OnBootstrapComplete (server.go).
		s.StartPortScanner(runtime.ID)
	}()
}

// provisionBuildsDevcontainer reports whether provisioning runtime can run a
// devcontainer image build, the work the per-node build slot (buildQueue,
// WORKSPACE_BUILD_QUEUE_DEPTH) exists to serialize.
//
// Condition: "this setup builds a devcontainer image". Signal: the agent is not
// standalone, the runtime is not lightweight, and the workspace is not a cloned
// repository without a devcontainer config. These are the facts the provisioning
// path itself branches on: provisionWorkspaceRuntimeWithLifecycleLockHeld returns
// before bootstrap in standalone mode; bootstrap.PrepareWorkspace starts the
// ready-made default image without a build when ProvisionState.Lightweight is set;
// and it does the same for a repository with no devcontainer config, reading the
// clone that is already on disk for a restart or rebuild (it does not re-clone).
// That third fact is also what the control plane counts: /ready reports the setup's
// effective profile, and a restarted workspace whose last setup was lightweight is
// not counted as a queued build (startupQueueWorkspaceSql). So a setup this returns
// false for cannot reach a build, while every create that may build and every
// restart or rebuild of a repository with a config still takes the slot.
// (Container recovery, snapshot restore and the legacy BootstrapWorkspace boot path
// never went through this slot; that is unchanged.)
//
// They diverge in one direction only: a full-profile create on a repository with no
// devcontainer config also starts the default image, but that is known only after
// the clone, so it still queues. That over-queues; it never lets a build run
// unqueued. A named config (DevcontainerConfigName) always queues. Lightweight is a
// *bool in workspaceRuntimeOpts, so no caller that omits it can clear it
// (.claude/rules/73).
func (s *Server) provisionBuildsDevcontainer(runtime WorkspaceRuntime) bool {
	if s.config != nil && s.config.IsStandaloneMode() {
		return false
	}
	if runtime.Lightweight {
		return false
	}
	if runtime.DevcontainerConfigName == "" && bootstrap.ClonedRepositoryHasNoDevcontainerConfig(runtime.WorkspaceDir) {
		return false
	}
	return true
}

func (s *Server) acquireBuildSlot(workspaceID string) {
	if s.buildQueue == nil {
		return
	}
	slog.Info("Workspace provisioning waiting for build slot", "workspace", workspaceID)
	s.buildQueue <- struct{}{}
	slog.Info("Workspace provisioning acquired build slot", "workspace", workspaceID)
}

func (s *Server) releaseBuildSlot(workspaceID string) {
	if s.buildQueue == nil {
		return
	}
	select {
	case <-s.buildQueue:
		slog.Info("Workspace provisioning released build slot", "workspace", workspaceID)
	default:
	}
}

func (s *Server) notifyWorkspaceBuildStarted(runtime WorkspaceRuntime) {
	projectID := strings.TrimSpace(runtime.ProjectID)
	taskID := strings.TrimSpace(runtime.TaskID)
	callbackToken := strings.TrimSpace(runtime.CallbackToken)
	if projectID == "" || taskID == "" || callbackToken == "" || s.config.ControlPlaneURL == "" {
		return
	}

	ctx := context.Background()
	cancel := func() {}
	if s.config.WorkspaceReadyCallbackTimeout > 0 {
		ctx, cancel = context.WithTimeout(ctx, s.config.WorkspaceReadyCallbackTimeout)
	}
	defer cancel()

	if err := s.notifyBuildStarted(ctx, projectID, taskID, runtime.ID, callbackToken); err != nil {
		slog.Warn("Build-started callback failed", "workspace", runtime.ID, "taskId", taskID, "error", err)
	}
}

func (s *Server) snapshotWorkspaceRuntime(runtime *WorkspaceRuntime) WorkspaceRuntime {
	if runtime == nil {
		return WorkspaceRuntime{}
	}
	s.workspaceMu.RLock()
	defer s.workspaceMu.RUnlock()
	return *runtime
}

func (s *Server) applyProvisionedContainerUser(workspaceID string, detected string) {
	nextUser := strings.TrimSpace(detected)
	if workspaceID == "" || nextUser == "" {
		return
	}

	s.workspaceMu.Lock()
	runtime := s.workspaces[workspaceID]
	if runtime == nil || strings.TrimSpace(runtime.ContainerUser) == nextUser {
		s.workspaceMu.Unlock()
		return
	}
	runtime.ContainerUser = nextUser
	s.workspaceMu.Unlock()

}

type createWorkspaceRequest struct {
	WorkspaceID            string `json:"workspaceId"`
	Repository             string `json:"repository"`
	Branch                 string `json:"branch"`
	BaseBranch             string `json:"baseBranch,omitempty"`
	DefaultBranch          string `json:"defaultBranch,omitempty"`
	RepoProvider           string `json:"repoProvider,omitempty"`
	CloneURL               string `json:"cloneUrl,omitempty"`
	RepositoryHost         string `json:"repositoryHost,omitempty"`
	InternalGitURL         string `json:"internalGitUrl,omitempty"`
	RepositoryPath         string `json:"repositoryPath,omitempty"`
	CallbackToken          string `json:"callbackToken,omitempty"`
	ProjectID              string `json:"projectId,omitempty"`
	TaskID                 string `json:"taskId,omitempty"`
	GitUserName            string `json:"gitUserName,omitempty"`
	GitUserEmail           string `json:"gitUserEmail,omitempty"`
	GitHubID               string `json:"githubId,omitempty"`
	Lightweight            bool   `json:"lightweight,omitempty"`
	DevcontainerConfigName string `json:"devcontainerConfigName,omitempty"`
}
