package deploy

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"github.com/workspace/vm-agent/internal/cache"
)

// Engine manages the deployment lifecycle: reconcile, apply, revert, observe.
type Engine struct {
	disk *DiskState
	cfg  EngineConfig

	verifierMu sync.RWMutex
	verifier   *Verifier

	// Callback token is rotated by the heartbeat goroutine via SetCallbackToken
	// while fetchRelease (running on the apply goroutine) reads it. Guard it with
	// its own mutex to avoid a data race on concurrent rotate/read.
	tokenMu       sync.RWMutex
	callbackToken string

	// Apply mutex: only one apply at a time. Use TryLock() to reject concurrent applies.
	applyMu sync.Mutex

	// Concurrent stop owners share one result; applies still reject promptly.
	teardownMu     sync.Mutex
	teardownFlight *deploymentTeardownFlight

	// Observed state (thread-safe reads)
	observedMu sync.RWMutex
	observed   ObservedState

	// Seq of the apply currently running. Read from the goroutine draining a
	// child process's output, written by Apply, so it needs its own guard.
	activeSeqMu sync.RWMutex
	activeSeq   int64
}

// DockerLoginFunc is the signature for authenticating to a container registry.
type DockerLoginFunc func(ctx context.Context, registry, username, password string) error

type ApplyProgressFunc func(ctx context.Context, event ApplyProgressEvent)

// ApplyLivenessFunc reports that a long-running apply step is still doing work,
// WITHOUT persisting a release event.
//
// The apply watchdog is an idle timer fed by ApplyProgressFunc, i.e. by the same
// events that become deployment_release_events rows. `docker compose up` emits
// one event when it starts and then nothing until it returns, so a legitimately
// slow image pull looked identical to a hung apply and got SIGKILLed at the idle
// timeout. Compose reports pull/extract progress on stderr continuously, so that
// output is the liveness signal — but it is far too chatty to persist as events.
type ApplyLivenessFunc func(environmentID string, seq int64)

type ApplyProgressEvent struct {
	EnvironmentID string
	NodeID        string
	Seq           int64
	Level         string
	EventType     string
	Step          string
	Message       string
	Detail        map[string]any
}

// Apply executes an apply payload: verify, write to disk, pull, up, health check.
// Returns an error if the apply is rejected (signature, mutex, etc.) or fails.
func (e *Engine) Apply(ctx context.Context, payload *ApplyPayload) error {
	// Acquire apply mutex — TryLock rejects concurrent applies immediately
	if !e.applyMu.TryLock() {
		return fmt.Errorf("apply in progress")
	}
	defer e.applyMu.Unlock()
	return e.applyLocked(ctx, payload)
}

func (e *Engine) applyLocked(ctx context.Context, payload *ApplyPayload) error {
	// Address liveness signals from child processes (compose) to this release's
	// watchdog for the duration of the apply, including the revert path.
	if payload != nil {
		defer e.setActiveApplySeq(payload.Seq)()
	}

	// Get current applied seq for verification
	currentSeq, err := e.disk.CurrentSeq()
	if err != nil {
		return fmt.Errorf("read current seq: %w", err)
	}

	// Verify signature and binding constraints
	e.verifierMu.RLock()
	verifier := e.verifier
	e.verifierMu.RUnlock()
	if verifier == nil {
		return fmt.Errorf("no signature verifier configured — refusing to apply unsigned payload")
	}
	if err := verifier.Verify(payload, e.cfg.EnvironmentID, e.cfg.NodeID, currentSeq); err != nil {
		return fmt.Errorf("payload verification failed: %w", err)
	}
	if err := validateVolumeMountsForEnvironment(e.cfg.EnvironmentID, payload.VolumeMounts); err != nil {
		return fmt.Errorf("volume mount validation failed: %w", err)
	}
	e.reportApplyEvent(ctx, payload, "info", "deployment.apply.payload_verified", "verify_payload", "deployment payload verified", map[string]any{"previousSeq": currentSeq})

	slog.Info("deploy.apply: starting",
		"seq", payload.Seq, "prevSeq", currentSeq)
	e.reportApplyEvent(ctx, payload, "info", "deployment.apply.started", "apply", "deployment apply started", map[string]any{"previousSeq": currentSeq, "artifactCount": len(payload.Artifacts)})
	applyEnv := payload.InterpolationEnv
	redactor := newEnvRedactor(applyEnv)

	// Mark as applying
	now := time.Now().UTC()
	newState := &ReleaseState{
		Seq:              payload.Seq,
		EnvironmentID:    payload.EnvironmentID,
		NodeID:           payload.NodeID,
		Status:           StatusApplying,
		AppliedAt:        now,
		VolumeMountRoots: volumeMountRootsFromPayload(payload.VolumeMounts),
	}

	e.setObserved(ObservedState{
		AppliedSeq: payload.Seq,
		Status:     StatusApplying,
	})

	// Write release to disk
	caddyfile, err := GenerateCaddySnippet(payload.Routes, e.cfg.AppIngressLoopbackPort > 0)
	if err != nil {
		return fmt.Errorf("generate Caddyfile: %w", err)
	}
	if err := e.disk.WriteRelease(newState, payload.ComposeYAML, caddyfile); err != nil {
		return fmt.Errorf("write release to disk: %w", err)
	}
	e.reportApplyEvent(ctx, payload, "info", "deployment.apply.release_written", "write_release", "release files written to disk", nil)

	// Tear down the previous release's containers to free host ports.
	// Each release renders as a distinct compose project, so consecutive releases
	// compete for the same host port. We must down the old project before upping
	// the new one to avoid port-bind failures.
	var removedRoots []string
	if currentSeq > 0 {
		prevComposeFile := e.disk.ComposeFilePath(currentSeq)
		slog.Info("deploy.apply: tearing down previous release to free ports",
			"prevSeq", currentSeq)
		e.reportApplyEvent(ctx, payload, "info", "deployment.apply.previous_down_started", "previous_down", "stopping previous release containers", map[string]any{"previousSeq": currentSeq})
		if err := e.composeDown(ctx, prevComposeFile, applyEnv); err != nil {
			slog.Warn("deploy.apply: failed to tear down previous release",
				"prevSeq", currentSeq, "error", err)
			e.reportApplyEvent(ctx, payload, "warn", "deployment.apply.previous_down_failed", "previous_down", "failed to stop previous release containers", map[string]any{"previousSeq": currentSeq, "error": err.Error()})
			// Continue anyway — the port may still be free if the previous
			// containers already exited or were removed externally.
		} else {
			e.reportApplyEvent(ctx, payload, "info", "deployment.apply.previous_down_completed", "previous_down", "previous release containers stopped", map[string]any{"previousSeq": currentSeq})
		}
		var err error
		removedRoots, err = e.removedVolumeMountRoots(currentSeq, newState.VolumeMountRoots)
		if err != nil {
			return e.handleApplyFailure(ctx, newState, currentSeq, redactor.redactError(fmt.Errorf("read removed volume mounts: %w", err)), applyEnv)
		}
	}

	if err := e.prepareApplyRuntime(ctx, payload); err != nil {
		return e.handleApplyFailure(ctx, newState, currentSeq, redactor.redactError(err), applyEnv)
	}

	// Execute docker compose
	composeFile := e.disk.ComposeFilePath(payload.Seq)
	e.reportApplyEvent(ctx, payload, "info", "deployment.apply.artifacts_load_started", "load_artifacts", "loading image artifacts", map[string]any{"artifactCount": len(payload.Artifacts)})
	if err := e.loadImageArtifacts(ctx, payload.Artifacts); err != nil {
		return e.handleApplyFailure(ctx, newState, currentSeq, redactor.redactError(fmt.Errorf("load image artifacts: %w", err)), applyEnv)
	}
	e.reportApplyEvent(ctx, payload, "info", "deployment.apply.artifacts_load_completed", "load_artifacts", "image artifacts loaded", map[string]any{"artifactCount": len(payload.Artifacts)})
	e.reportApplyEvent(ctx, payload, "info", "deployment.apply.compose_config_started", "compose_config", "running compose config preflight", nil)
	if err := e.composeConfigPreflight(ctx, composeFile, applyEnv); err != nil {
		return e.handleApplyFailure(ctx, newState, currentSeq, redactor.redactError(fmt.Errorf("compose config: %w", err)), applyEnv)
	}
	e.reportApplyEvent(ctx, payload, "info", "deployment.apply.compose_config_completed", "compose_config", "compose config preflight completed", nil)

	if len(payload.Artifacts) == 0 {
		e.reportApplyEvent(ctx, payload, "info", "deployment.apply.compose_pull_started", "compose_pull", "pulling compose images", nil)
		if err := e.composePull(ctx, composeFile, applyEnv); err != nil {
			return e.handleApplyFailure(ctx, newState, currentSeq, redactor.redactError(fmt.Errorf("compose pull: %w", err)), applyEnv)
		}
		e.reportApplyEvent(ctx, payload, "info", "deployment.apply.compose_pull_completed", "compose_pull", "compose images pulled", nil)
	} else {
		slog.Info("deploy.apply: skipping compose pull for artifact-backed release",
			"seq", payload.Seq, "artifactCount", len(payload.Artifacts))
		e.reportApplyEvent(ctx, payload, "info", "deployment.apply.compose_pull_skipped", "compose_pull", "skipped compose pull for artifact-backed release", map[string]any{"artifactCount": len(payload.Artifacts)})
	}

	e.reportApplyEvent(ctx, payload, "info", "deployment.apply.compose_up_started", "compose_up", "starting compose services", nil)
	if err := e.composeUp(ctx, composeFile, applyEnv); err != nil {
		return e.handleApplyFailure(ctx, newState, currentSeq, redactor.redactError(fmt.Errorf("compose up: %w", err)), applyEnv)
	}
	e.reportApplyEvent(ctx, payload, "info", "deployment.apply.compose_up_completed", "compose_up", "compose services started", nil)

	// Wait for health checks
	e.reportApplyEvent(ctx, payload, "info", "deployment.apply.health_check_started", "health_check", "waiting for deployment health checks", nil)
	if err := e.waitForHealth(ctx, payload.Seq, payload.Routes, applyEnv); err != nil {
		// waitForHealth already redacts docker compose diagnostics while keeping
		// typed timeout details available for observed-state reporting.
		return e.handleApplyFailure(ctx, newState, currentSeq, fmt.Errorf("health check: %w", err), applyEnv)
	}
	e.reportApplyEvent(ctx, payload, "info", "deployment.apply.health_check_completed", "health_check", "deployment health checks passed", nil)

	e.reportApplyEvent(ctx, payload, "info", "deployment.apply.caddy_reload_started", "caddy_reload", "reloading Caddy configuration", nil)
	if err := e.reloadCaddy(ctx, e.disk.CaddyfilePath(payload.Seq)); err != nil {
		return e.handleApplyFailure(ctx, newState, currentSeq, redactor.redactError(fmt.Errorf("caddy reload: %w", err)), applyEnv)
	}
	e.reportApplyEvent(ctx, payload, "info", "deployment.apply.caddy_reload_completed", "caddy_reload", "Caddy configuration reloaded", nil)

	newState.Status = StatusApplied
	if err := e.disk.UpdateState(newState); err != nil {
		return e.handleApplyFailure(ctx, newState, currentSeq, redactor.redactError(fmt.Errorf("update applied metadata: %w", err)), applyEnv)
	}
	e.reportApplyEvent(ctx, payload, "info", "deployment.apply.state_persisted", "persist_state", "applied state persisted", nil)

	// Success: update current pointer only after metadata is durably applied.
	if err := e.disk.SetCurrent(payload.Seq); err != nil {
		return e.handleApplyFailure(ctx, newState, currentSeq, redactor.redactError(fmt.Errorf("set current pointer: %w", err)), applyEnv)
	}

	if len(removedRoots) > 0 {
		if err := e.teardownVolumeMountRoots(ctx, removedRoots); err != nil {
			slog.Warn("deploy.apply: failed to teardown removed volume mounts after successful update",
				"seq", payload.Seq, "error", err)
			e.reportApplyEvent(ctx, payload, "warn", "deployment.apply.removed_volume_teardown_failed", "volume_mounts", "failed to teardown removed volume mounts after successful update", map[string]any{"error": err.Error()})
		}
	}

	services, _ := e.inspectServices(ctx, payload.Seq, applyEnv)
	e.setObserved(ObservedState{
		AppliedSeq: payload.Seq,
		Status:     StatusApplied,
		Services:   services,
	})

	slog.Info("deploy.apply: success", "seq", payload.Seq)
	e.reportApplyEvent(ctx, payload, "info", "deployment.apply.succeeded", "succeeded", "deployment apply succeeded", nil)
	return nil
}

// prepareApplyRuntime authenticates image pulls and verifies provider volumes
// before any artifact or Compose operation can start containers.
func (e *Engine) prepareApplyRuntime(ctx context.Context, payload *ApplyPayload) error {
	// Authenticate to private registry if credentials are provided
	if payload.RegistryCredentials != nil {
		slog.Info("deploy.apply: authenticating to container registry",
			"server", payload.RegistryCredentials.Server)
		e.reportApplyEvent(ctx, payload, "info", "deployment.apply.registry_login_started", "registry_login", "authenticating to container registry", map[string]any{"server": payload.RegistryCredentials.Server})
		loginFn := e.cfg.DockerLogin
		if loginFn == nil {
			loginFn = cache.DockerLogin
		}
		if err := loginFn(ctx,
			payload.RegistryCredentials.Server,
			payload.RegistryCredentials.Username,
			payload.RegistryCredentials.Password,
		); err != nil {
			return fmt.Errorf("docker login: %w", err)
		}
		e.reportApplyEvent(ctx, payload, "info", "deployment.apply.registry_login_completed", "registry_login", "container registry authentication completed", map[string]any{"server": payload.RegistryCredentials.Server})
	}

	if len(payload.VolumeMounts) > 0 {
		volumeMounter := e.cfg.VolumeMounter
		if volumeMounter == nil {
			volumeMounter = NewRealVolumeMounter()
		}
		e.reportApplyEvent(ctx, payload, "info", "deployment.apply.volume_mount_started", "volume_mounts", "mounting deployment volumes", map[string]any{"volumeMountCount": len(payload.VolumeMounts)})
		if err := volumeMounter.MountVolumes(ctx, payload.VolumeMounts); err != nil {
			return fmt.Errorf("mount volumes: %w", err)
		}
		e.reportApplyEvent(ctx, payload, "info", "deployment.apply.volume_mount_completed", "volume_mounts", "deployment volumes mounted", map[string]any{"volumeMountCount": len(payload.VolumeMounts)})
	}

	// Volume mount guard: refuse to apply if required SAM volumes are not mounted.
	// This prevents starting containers against a fell-through empty directory
	// when the provider volume has not been attached to this node.
	mountChecker := e.cfg.MountChecker
	if mountChecker == nil {
		mountChecker = RealMountChecker{}
	}
	if err := verifyVolumeMounts(payload.ComposeYAML, mountChecker); err != nil {
		return err
	}
	e.reportApplyEvent(ctx, payload, "info", "deployment.apply.volume_mounts_verified", "volume_mounts", "volume mounts verified", nil)

	return nil
}

// handleApplyFailure reverts to the previous release or marks as failed-initial.
func (e *Engine) handleApplyFailure(ctx context.Context, state *ReleaseState, previousSeq int64, applyErr error, applyEnv map[string]string) error {
	slog.Error("deploy.apply: failed, reverting",
		"seq", state.Seq, "prevSeq", previousSeq, "error", applyErr)
	e.reportApplyEvent(ctx, &ApplyPayload{EnvironmentID: state.EnvironmentID, NodeID: state.NodeID, Seq: state.Seq}, "error", "deployment.apply.failed", "failed", "deployment apply failed", map[string]any{"previousSeq": previousSeq, "error": applyErr.Error()})

	state.FailedAt = time.Now().UTC()
	state.ErrorMessage = applyErr.Error()

	if previousSeq == 0 {
		// First release with nothing to revert to
		state.Status = StatusFailedInitial

		// Stop any containers that may have started
		composeFile := e.disk.ComposeFilePath(state.Seq)
		e.reportApplyEvent(ctx, &ApplyPayload{EnvironmentID: state.EnvironmentID, NodeID: state.NodeID, Seq: state.Seq}, "info", "deployment.apply.cleanup_started", "cleanup_failed_initial", "stopping containers after failed initial apply", nil)
		if err := e.composeDown(ctx, composeFile, applyEnv); err != nil {
			slog.Warn("deploy.apply: failed to stop containers after failed-initial",
				"error", err)
		}
		if err := e.clearActiveCaddySnippet(ctx); err != nil {
			slog.Warn("deploy.apply: failed to clear Caddy snippet after failed-initial",
				"error", err)
		}

		var persistenceErrs []error
		if err := e.teardownVolumeMountRoots(ctx, state.VolumeMountRoots); err != nil {
			slog.Warn("deploy.apply: failed to teardown volume mounts after failed-initial",
				"error", err)
			persistenceErrs = append(persistenceErrs, fmt.Errorf("teardown failed-initial volume mounts: %w", err))
		}
		if err := e.disk.UpdateState(state); err != nil {
			slog.Error("deploy.apply: failed to persist failed-initial state",
				"seq", state.Seq, "error", err)
			persistenceErrs = append(persistenceErrs, fmt.Errorf("persist failed-initial state: %w", err))
		}
		var healthErr *healthTimeoutError
		var failedServices []ServiceState
		if errors.As(applyErr, &healthErr) {
			failedServices = healthErr.Services()
		}
		e.setObserved(ObservedState{
			AppliedSeq:   0,
			Status:       StatusFailedInitial,
			ErrorMessage: applyErr.Error(),
			Services:     failedServices,
		})
		e.reportApplyEvent(ctx, &ApplyPayload{EnvironmentID: state.EnvironmentID, NodeID: state.NodeID, Seq: state.Seq}, "error", "deployment.apply.failed_initial", "failed_initial", "deployment apply failed with no previous release to revert to", map[string]any{"error": applyErr.Error()})
		return errors.Join(
			fmt.Errorf("apply failed (no previous release to revert): %w", applyErr),
			errors.Join(persistenceErrs...),
		)
	}

	// Revert to previous release
	var recoveryErrs []error
	state.Status = StatusFailed
	e.reportApplyEvent(ctx, &ApplyPayload{EnvironmentID: state.EnvironmentID, NodeID: state.NodeID, Seq: state.Seq}, "info", "deployment.apply.revert_started", "revert", "reverting to previous release", map[string]any{"previousSeq": previousSeq})
	if err := e.disk.UpdateState(state); err != nil {
		slog.Error("deploy.apply: failed to persist failed release state",
			"seq", state.Seq, "error", err)
		recoveryErrs = append(recoveryErrs, fmt.Errorf("persist failed release state: %w", err))
	}

	// Tear down the partially-started new release before bringing the previous
	// one back up. Otherwise its containers may still hold the host port and the
	// revert composeUp fails with "port already in use" — the exact rebind
	// conflict T1 prevents on the happy path. Best-effort: log and continue.
	newComposeFile := e.disk.ComposeFilePath(state.Seq)
	if err := e.composeDown(ctx, newComposeFile, applyEnv); err != nil {
		slog.Warn("deploy.apply: failed to stop new release before revert",
			"seq", state.Seq, "error", err)
	}
	previousRoots, rootsErr := e.releaseVolumeMountRoots(previousSeq)
	if rootsErr != nil {
		recoveryErrs = append(recoveryErrs, fmt.Errorf("read previous volume mount roots: %w", rootsErr))
	}
	if err := e.teardownVolumeMountRoots(ctx, subtractVolumeMountRoots(state.VolumeMountRoots, previousRoots)); err != nil {
		slog.Warn("deploy.apply: failed to teardown new release volume mounts before revert",
			"seq", state.Seq, "error", err)
		recoveryErrs = append(recoveryErrs, fmt.Errorf("teardown failed release volume mounts: %w", err))
	}

	prevComposeFile := e.disk.ComposeFilePath(previousSeq)
	if err := e.composeUp(ctx, prevComposeFile, applyEnv); err != nil {
		slog.Error("deploy.apply: revert also failed",
			"prevSeq", previousSeq, "error", err)
		e.setObserved(ObservedState{
			AppliedSeq:   previousSeq,
			Status:       StatusFailed,
			ErrorMessage: applyErr.Error(),
		})
		return errors.Join(
			fmt.Errorf("apply failed and revert failed: apply=%w, revert=%v", applyErr, err),
			errors.Join(recoveryErrs...),
		)
	}

	if err := e.reloadCaddy(ctx, e.disk.CaddyfilePath(previousSeq)); err != nil {
		slog.Error("deploy.apply: caddy reload for reverted release failed",
			"prevSeq", previousSeq, "error", err)
		recoveryErrs = append(recoveryErrs, fmt.Errorf("reload reverted caddy: %w", err))
	}

	// Restore current pointer to previous
	if err := e.disk.SetCurrent(previousSeq); err != nil {
		slog.Error("deploy.apply: failed to restore current pointer after revert",
			"prevSeq", previousSeq, "error", err)
		recoveryErrs = append(recoveryErrs, fmt.Errorf("restore current pointer after revert: %w", err))
	}

	// Update previous release state to show it was reverted-to
	prevState, err := e.disk.ReadState(previousSeq)
	if err == nil {
		prevState.Status = StatusApplied
		if err := e.disk.UpdateState(prevState); err != nil {
			slog.Error("deploy.apply: failed to persist reverted release state",
				"prevSeq", previousSeq, "error", err)
			recoveryErrs = append(recoveryErrs, fmt.Errorf("persist reverted release state: %w", err))
		}
	} else {
		slog.Error("deploy.apply: failed to read previous release state after revert",
			"prevSeq", previousSeq, "error", err)
		recoveryErrs = append(recoveryErrs, fmt.Errorf("read previous release state after revert: %w", err))
	}

	services, _ := e.inspectServices(ctx, previousSeq, applyEnv)
	e.setObserved(ObservedState{
		AppliedSeq:   previousSeq,
		Status:       StatusReverted,
		ErrorMessage: applyErr.Error(),
		Services:     services,
	})

	slog.Info("deploy.apply: reverted to previous release",
		"failedSeq", state.Seq, "revertedTo", previousSeq)
	e.reportApplyEvent(ctx, &ApplyPayload{EnvironmentID: state.EnvironmentID, NodeID: state.NodeID, Seq: state.Seq}, "warn", "deployment.apply.reverted", "revert", "deployment reverted to previous release", map[string]any{"previousSeq": previousSeq, "error": applyErr.Error()})
	return errors.Join(
		fmt.Errorf("apply failed, reverted to seq %d: %w", previousSeq, applyErr),
		errors.Join(recoveryErrs...),
	)
}

// GetObserved returns the current observed deployment state (thread-safe).
func (e *Engine) GetObserved() ObservedState {
	e.observedMu.RLock()
	defer e.observedMu.RUnlock()
	return e.observed
}

func (e *Engine) setObserved(state ObservedState) {
	e.observedMu.Lock()
	e.observed = state
	e.observedMu.Unlock()
}
