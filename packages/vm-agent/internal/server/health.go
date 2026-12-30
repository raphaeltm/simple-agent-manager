package server

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"strings"
	"time"

	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/deploy"
	"github.com/workspace/vm-agent/internal/sysinfo"
)

func nowUTC() time.Time {
	return time.Now().UTC()
}

// getCallbackToken returns the current callback token (thread-safe).
func (s *Server) getCallbackToken() string {
	s.callbackTokenMu.RLock()
	defer s.callbackTokenMu.RUnlock()
	return s.callbackToken
}

// setCallbackToken updates the callback token and propagates it to subsystems
// that can safely use a node-level token. Message reporters keep workspace
// tokens because they call workspace-scoped endpoints.
func (s *Server) setCallbackToken(token string) {
	s.callbackTokenMu.Lock()
	s.callbackToken = token
	s.callbackTokenMu.Unlock()

	// Propagate to error reporter.
	s.errorReporter.SetToken(token)

	// Propagate to all per-workspace message reporters.
	s.setTokenAllReporters()

	// SessionHosts obtain their own workspace credential at construction.
	// A node token must not be copied into their runtime configuration.

	for _, engine := range s.deploymentEnginesSnapshot() {
		engine.SetCallbackToken(token)
	}
}

// nodeControlPlaneURL is the base address for calls that present the node's own callback token.
func (s *Server) nodeControlPlaneURL() string {
	return strings.TrimRight(firstNonEmpty(s.config.NodeControlPlaneURL, s.config.ControlPlaneURL), "/")
}

type deploymentEnvironmentResponse struct {
	EnvironmentID string `json:"environmentId"`
}

type deploymentPendingReleaseResponse struct {
	EnvironmentID string `json:"environmentId"`
	Seq           int64  `json:"seq"`
}

type deploymentPendingRouteConfigResponse struct {
	EnvironmentID string `json:"environmentId"`
	Revision      int64  `json:"revision"`
}

type deploymentHeartbeatResponse struct {
	Environments        *[]deploymentEnvironmentResponse       `json:"environments,omitempty"`
	RetireEnvironments  []deploymentEnvironmentResponse        `json:"retireEnvironments,omitempty"`
	PendingReleases     []deploymentPendingReleaseResponse     `json:"pendingReleases"`
	PendingRouteConfigs []deploymentPendingRouteConfigResponse `json:"pendingRouteConfigs,omitempty"`
	DeployPubKey        string                                 `json:"deployPubKey,omitempty"`
}

// heartbeatResponse is the expected JSON response from the heartbeat endpoint.
type heartbeatResponse struct {
	Status          string `json:"status"`
	LastHeartbeatAt string `json:"lastHeartbeatAt"`
	HealthStatus    string `json:"healthStatus"`
	RefreshedToken  string `json:"refreshedToken,omitempty"`

	// Deployment mode fields
	PendingReleaseSeq int64                       `json:"pendingReleaseSeq,omitempty"`
	DeployPubKey      string                      `json:"deployPubKey,omitempty"` // Refreshed signing public key (base64)
	Deployment        deploymentHeartbeatResponse `json:"deployment,omitempty"`
}

func (s *Server) sendNodeHeartbeat() bool {
	if s.controlPlaneCallbacksStopped() {
		return false
	}

	url := s.nodeControlPlaneURL() + "/api/nodes/" + s.config.NodeID + "/heartbeat"

	payload := map[string]interface{}{
		"activeWorkspaces":   s.activeWorkspaceCount(),
		"creatingWorkspaces": s.creatingWorkspaceCount(),
		"nodeId":             s.config.NodeID,
		"agentVersion":       sysinfo.Version,
	}
	s.addDockerMode(context.Background(), payload)

	if s.config.Role == config.RoleDeployment {
		payload["deployment"] = s.deploymentHeartbeatPayload()
	}

	s.enrichNodeHeartbeatMetrics(payload)

	body, err := json.Marshal(payload)
	if err != nil {
		slog.Error("Node heartbeat payload marshal failed", "error", err)
		return false
	}

	token, revision := s.nodeCallbackIdentity()
	resp, err := s.postNodeIdentityCallback(url, body, token)
	if err != nil {
		slog.Error("Node heartbeat failed", "error", err)
		return false
	}
	defer resp.Body.Close()

	if s.nodeIdentityCallbackFailed(nodeHeartbeatCallback, resp, token, revision) {
		return false
	}

	// Parse response to check for a refreshed callback token.
	respBody, readErr := io.ReadAll(io.LimitReader(resp.Body, 8192))
	if readErr != nil {
		slog.Warn("Failed to read heartbeat response body", "error", readErr)
		return false
	}

	var hbResp heartbeatResponse
	if err := json.Unmarshal(respBody, &hbResp); err != nil {
		slog.Warn("Failed to parse heartbeat response", "error", err)
		return false
	}

	if hbResp.RefreshedToken != "" {
		if err := s.refreshNodeCallbackToken(token, revision, hbResp.RefreshedToken); err != nil {
			slog.Warn("Could not persist refreshed node callback credential")
			return false
		}
	}

	if s.config.Role == config.RoleDeployment {
		s.handleDeploymentHeartbeatResponse(hbResp)
	}

	// Heartbeat succeeded — connectivity to the control plane is confirmed.
	// Resume one durable eviction callback without delaying the heartbeat ticker.
	go s.retryPendingEvictionCallbacks()
	// Renew workspace callback tokens that are past their refresh point.
	go s.renewDueWorkspaceCallbackTokensOnce()
	// Hand workspace credentials a machine service has not taken yet to it (own machines only).
	go s.handOverWorkspaceTokensToMachineOnce()
	// Renew SAM MCP tokens close to their hard lifetime (installed when sessions are idle).
	go s.renewDueSamMcpTokensOnce()

	// Retry any pending workspace-ready callbacks in a background goroutine
	// so the heartbeat ticker is not blocked by potentially slow HTTP calls.
	go func() {
		if !s.readyRetryMu.TryLock() {
			return // previous retry run still in flight — skip this cycle
		}
		defer s.readyRetryMu.Unlock()
		s.retryPendingReadyCallbacks()
	}()
	return true
}

func (s *Server) runDetachedDeploymentApply(environmentID string, seq int64, engine *deploy.Engine) {
	jobID := applyJobID(environmentID, seq)

	// Skip if an identical apply is already running. Deferred so the claim is
	// released even if the apply panics — otherwise this job id stays wedged and
	// the node stops applying that release entirely.
	releaseClaim, claimed := s.claimJob(jobID)
	if !claimed {
		slog.Info("deploy: apply already in flight; skipping duplicate",
			"environmentId", environmentID, "seq", seq)
		return
	}
	defer releaseClaim()

	s.persistVMJobStart(jobID, vmJobKindApply, environmentID, vmJobStatusStarting, "accepted")
	cleanup := s.registerApplyWatchdog(jobID)
	defer cleanup()

	ctx, cancel := context.WithCancelCause(context.Background())
	defer cancel(nil)

	progress := s.applyProgressChannel(jobID)
	idleTimeout := s.config.DeployApplyIdleTimeout
	if idleTimeout <= 0 {
		idleTimeout = config.DefaultDeployApplyIdleTimeout
	}
	timer := time.NewTimer(idleTimeout)
	defer timer.Stop()

	done := make(chan error, 1)
	go func() {
		done <- engine.FetchAndApply(ctx, seq)
	}()

	for {
		select {
		case err := <-done:
			if err != nil {
				s.persistVMJobComplete(jobID, vmJobStatusFailed, "failed", err.Error(), nil)
				slog.Error("deploy: fetch and apply failed",
					"environmentId", environmentID, "seq", seq, "error", err)
				return
			}
			s.persistVMJobComplete(jobID, vmJobStatusSucceeded, "succeeded", "", map[string]any{"seq": seq})
			return
		case <-progress:
			if !timer.Stop() {
				select {
				case <-timer.C:
				default:
				}
			}
			timer.Reset(idleTimeout)
		case <-timer.C:
			stallErr := fmt.Errorf("deployment apply stalled: no progress for %s", idleTimeout)
			cancel(stallErr)
			applyErr := <-done

			succeeded, failure := stalledApplyResult(stallErr, applyErr)
			if succeeded {
				s.persistVMJobComplete(jobID, vmJobStatusSucceeded, "succeeded", "", map[string]any{"seq": seq})
				return
			}
			s.persistVMJobComplete(jobID, vmJobStatusFailed, "stalled", failure.Error(), nil)
			slog.Error("deploy: fetch and apply stalled",
				"environmentId", environmentID, "seq", seq, "error", failure)
			return
		}
	}
}

// stalledApplyResult decides what a fired apply idle timer actually means, once
// the child has reported back.
//
// Two distinct lies are possible here and this is where both are prevented:
//
//   - `done` is buffered, so select can pick the timer case even when the apply
//     had ALREADY SUCCEEDED and both cases were ready. Recording that as
//     "stalled" would fail a deployment that worked, so a nil child result means
//     believe the apply over our own timer.
//   - When the child really did fail, its error is a CONSEQUENCE of our cancel —
//     compose reports `signal: killed` because we killed it. Reporting only that
//     discards the diagnosis and makes a self-inflicted timeout indistinguishable
//     from an OOM kill, which is how the 2026-09-05 incident presented. So the
//     stall stays the primary cause with the child's output as context.
func stalledApplyResult(stallErr, applyErr error) (succeeded bool, failure error) {
	if applyErr == nil {
		return true, nil
	}
	return false, fmt.Errorf("%w (child result: %v)", stallErr, applyErr)
}

func (s *Server) runDetachedDeploymentRouteApply(environmentID string, revision int64, engine *deploy.Engine) {
	jobID := routeConfigJobID(environmentID, revision)

	// Same duplicate-spawn guard as the apply path: pending route configs are
	// re-advertised every heartbeat until observed.RoutingRevision catches up.
	releaseClaim, claimed := s.claimJob(jobID)
	if !claimed {
		slog.Info("deploy: route config apply already in flight; skipping duplicate",
			"environmentId", environmentID, "revision", revision)
		return
	}
	defer releaseClaim()

	s.persistVMJobStart(jobID, vmJobKindRouteConfig, environmentID, vmJobStatusStarting, "accepted")

	idleTimeout := s.config.DeployApplyIdleTimeout
	if idleTimeout <= 0 {
		idleTimeout = config.DefaultDeployApplyIdleTimeout
	}
	ctx, cancel := context.WithTimeout(context.Background(), idleTimeout)
	defer cancel()

	if err := engine.FetchAndApplyRoutes(ctx, revision); err != nil {
		s.persistVMJobComplete(jobID, vmJobStatusFailed, "failed", err.Error(), nil)
		slog.Error("deploy: fetch and apply route config failed", "environmentId", environmentID, "revision", revision, "error", err)
		return
	}
	s.persistVMJobComplete(jobID, vmJobStatusSucceeded, "succeeded", "", map[string]any{"revision": revision})
}
