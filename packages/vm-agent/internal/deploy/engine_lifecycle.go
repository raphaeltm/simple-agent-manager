package deploy

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"strings"
)

// ErrDeploymentLifecycleBusy means another operation still owns the disks.
var ErrDeploymentLifecycleBusy = errors.New("deployment environment lifecycle operation is in progress")

// Teardown stops the current compose project and removes only this
// environment's active Caddy snippet from the node-level import directory.
func (e *Engine) Teardown(ctx context.Context) (resultErr error) {
	flight, err := e.beginTeardown(ctx)
	if flight == nil {
		return err
	}
	// If this owner panics, coalesced callers must never receive success proof.
	resultErr = errors.New("deployment teardown did not complete")
	defer e.finishTeardown(flight, &resultErr)

	var errs []string
	mountRoots, hasReleases, rootsErr := e.teardownMountRoots()
	if rootsErr != nil {
		return fmt.Errorf("read teardown mount roots: %w", rootsErr)
	}
	interpolationEnv, envErr := e.fetchCurrentInterpolationEnv(ctx)
	if envErr != nil {
		slog.Warn("deploy.teardown: failed to fetch current interpolation env; falling back to label cleanup if compose down fails", "error", envErr)
	}
	currentSeq, currentErr := e.disk.CurrentSeq()
	if currentErr == nil && currentSeq == 0 {
		// An interrupted/failed first apply owns containers before SetCurrent.
		// Recover only a verified local release, never an unknown Docker project.
		currentSeq, currentErr = e.partialApplyTeardownSeq()
	}
	if currentErr != nil {
		return fmt.Errorf("read teardown release: %w", currentErr)
	}
	if currentSeq > 0 {
		composeFile := e.disk.ComposeFilePath(currentSeq)
		// A newer interrupted update can leave services absent from the current
		// compose file. Retire the entire environment project on explicit teardown.
		if err := e.runCompose(ctx, composeFile, interpolationEnv, "down", "--remove-orphans"); err != nil {
			errs = append(errs, fmt.Sprintf("compose down: %v", err))
			if envErr != nil {
				if fallbackErr := e.cleanupComposeProjectByLabel(ctx); fallbackErr != nil {
					errs = append(errs, fmt.Sprintf("compose label cleanup: %v", fallbackErr))
				}
			}
		}
	}

	// Even a failed first apply may have started containers before current was
	// persisted. Never unmount disks or acknowledge teardown while those remain.
	if err := CheckComposeProjectAbsent(ctx, e.cfg.DockerCmd, e.cfg.ComposeProjectName); err != nil {
		return fmt.Errorf("verify deployment teardown: %w", err)
	}

	if err := e.teardownVolumeMountRoots(ctx, mountRoots); err != nil {
		errs = append(errs, fmt.Sprintf("teardown volume mounts: %v", err))
	}

	// A genuinely fresh environment has no Caddy state to reload. Otherwise
	// reload even when a previous teardown removed the snippet then failed.
	_, rootErr := os.Stat(e.cfg.CaddyfilePath)
	_, snippetErr := os.Stat(e.activeSnippetPath())
	if hasReleases || !os.IsNotExist(rootErr) || !os.IsNotExist(snippetErr) {
		if err := e.clearActiveCaddySnippet(ctx); err != nil {
			errs = append(errs, fmt.Sprintf("clear Caddy routes: %v", err))
		}
	}

	if len(errs) > 0 {
		return fmt.Errorf("teardown environment %s: %s", e.cfg.EnvironmentID, strings.Join(errs, "; "))
	}
	if err := e.disk.ClearCurrent(); err != nil {
		return fmt.Errorf("teardown environment %s: %w", e.cfg.EnvironmentID, err)
	}
	e.setObserved(ObservedState{})
	return nil
}

// ReconcileOnStart reads disk state and verifies running containers match.
// It never recreates containers — it only updates the observed state.
func (e *Engine) ReconcileOnStart(ctx context.Context) error {
	state, err := e.disk.CurrentState()
	if err != nil {
		slog.Warn("deploy.reconcile: failed to read current state", "error", err)
		e.setObserved(ObservedState{})
		return nil // No state is a valid initial condition
	}
	if state == nil {
		slog.Info("deploy.reconcile: no previous release on disk")
		e.setObserved(ObservedState{})
		return nil
	}

	slog.Info("deploy.reconcile: found release on disk",
		"seq", state.Seq, "status", state.Status)

	// Check container state without modifying anything
	interpolationEnv, envErr := e.fetchCurrentInterpolationEnv(ctx)
	if envErr != nil {
		slog.Warn("deploy.reconcile: failed to fetch current interpolation env; skipping service details",
			"seq", state.Seq, "error", envErr)
		e.setObserved(ObservedState{
			AppliedSeq:      state.Seq,
			Status:          state.Status,
			RoutingRevision: state.RoutingRevision,
			RoutingStatus:   state.RoutingStatus,
			RoutingError:    state.RoutingError,
		})
		return nil
	}

	services, err := e.inspectServices(ctx, state.Seq, interpolationEnv)
	if err != nil {
		slog.Warn("deploy.reconcile: failed to inspect services",
			"seq", state.Seq, "error", err)
	}

	e.setObserved(ObservedState{
		AppliedSeq:      state.Seq,
		Status:          state.Status,
		RoutingRevision: state.RoutingRevision,
		RoutingStatus:   state.RoutingStatus,
		RoutingError:    state.RoutingError,
		Services:        services,
	})

	return nil
}

// A failed initial release has persisted mount roots but no current pointer.
// Retained releases also cover an interrupted cleanup after an update.
func (e *Engine) teardownMountRoots() ([]string, bool, error) {
	seqs, err := e.disk.listReleaseSeqs()
	if err != nil {
		return nil, false, err
	}
	var roots []string
	for _, seq := range seqs {
		releaseRoots, err := e.releaseVolumeMountRoots(seq)
		if err != nil {
			return nil, false, err
		}
		roots = append(roots, releaseRoots...)
	}
	return uniqueNonEmptyStrings(roots), len(seqs) > 0, nil
}

// partialApplyTeardownSeq identifies a release that could have reached Compose
// before becoming current. A file's mere presence is insufficient ownership.
func (e *Engine) partialApplyTeardownSeq() (int64, error) {
	seqs, err := e.disk.listReleaseSeqs()
	if err != nil {
		return 0, err
	}
	var latest int64
	for _, seq := range seqs {
		state, err := e.disk.ReadState(seq)
		if err != nil {
			continue
		}
		if state.Seq != seq || state.EnvironmentID != e.cfg.EnvironmentID || state.NodeID != e.cfg.NodeID {
			continue
		}
		if state.Status != StatusApplying && state.Status != StatusFailedInitial {
			continue
		}
		if seq > latest {
			latest = seq
		}
	}
	return latest, nil
}

// deploymentTeardownFlight's result is published by closing done.
type deploymentTeardownFlight struct {
	done chan struct{}
	err  error
}

// beginTeardown coalesces stop owners, while unrelated apply work stays busy.
// A joining caller waits only within its own request/retirement deadline.
func (e *Engine) beginTeardown(ctx context.Context) (*deploymentTeardownFlight, error) {
	e.teardownMu.Lock()
	if flight := e.teardownFlight; flight != nil {
		e.teardownMu.Unlock()
		select {
		case <-flight.done:
			return nil, flight.err
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	if !e.applyMu.TryLock() {
		e.teardownMu.Unlock()
		return nil, ErrDeploymentLifecycleBusy
	}
	flight := &deploymentTeardownFlight{done: make(chan struct{})}
	e.teardownFlight = flight
	e.teardownMu.Unlock()
	return flight, nil
}

func (e *Engine) finishTeardown(flight *deploymentTeardownFlight, resultErr *error) {
	e.teardownMu.Lock()
	defer e.teardownMu.Unlock()
	flight.err = *resultErr
	e.applyMu.Unlock()
	e.teardownFlight = nil
	close(flight.done)
}
