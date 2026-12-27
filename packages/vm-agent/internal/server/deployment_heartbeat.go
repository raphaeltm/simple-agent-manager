package server

import (
	"log/slog"
	"strings"

	"github.com/workspace/vm-agent/internal/deploy"
)

func (s *Server) deploymentHeartbeatPayload() map[string]interface{} {
	engines := s.deploymentEnginesSnapshot()
	environments := make([]map[string]interface{}, 0, len(engines))
	for environmentID, engine := range engines {
		observed := engine.GetObserved()
		deployPayload := map[string]interface{}{
			"environmentId": environmentID,
			"appliedSeq":    observed.AppliedSeq,
			"status":        string(observed.Status),
			"errorMessage":  observed.ErrorMessage,
			"services":      observed.Services,
		}
		if observed.RoutingRevision > 0 {
			deployPayload["routingRevision"] = observed.RoutingRevision
		}
		if observed.RoutingStatus != "" {
			deployPayload["routingStatus"] = observed.RoutingStatus
		}
		if observed.RoutingError != "" {
			deployPayload["routingError"] = observed.RoutingError
		}
		if observed.DeployStatus != nil {
			deployPayload["deployStatus"] = observed.DeployStatus
		}
		if observed.DiskTelemetry != nil {
			deployPayload["diskTelemetry"] = observed.DiskTelemetry
		}
		environments = append(environments, deployPayload)
	}
	return map[string]interface{}{"environments": environments}
}

func (s *Server) handleDeploymentHeartbeatResponse(hbResp heartbeatResponse) {
	deployPubKey := hbResp.DeployPubKey
	if hbResp.Deployment.DeployPubKey != "" {
		deployPubKey = hbResp.Deployment.DeployPubKey
	}
	s.discoverDeploymentHeartbeatEnvironments(hbResp)
	s.retireDeploymentHeartbeatEnvironments(hbResp)
	s.refreshDeploymentHeartbeatVerifier(deployPubKey)
	s.startDeploymentHeartbeatReleases(hbResp)
	s.startDeploymentHeartbeatRouteConfigs(hbResp)
}

func (s *Server) discoverDeploymentHeartbeatEnvironments(hbResp heartbeatResponse) {
	if hbResp.Deployment.Environments != nil {
		for _, env := range *hbResp.Deployment.Environments {
			environmentID := strings.TrimSpace(env.EnvironmentID)
			if environmentID == "" {
				continue
			}
			s.ensureDeployEngine(environmentID)
		}
	}
}

func (s *Server) retireDeploymentHeartbeatEnvironments(hbResp heartbeatResponse) {
	retireEnvironmentIDs := make(map[string]bool, len(hbResp.Deployment.RetireEnvironments))
	for _, env := range hbResp.Deployment.RetireEnvironments {
		environmentID := strings.TrimSpace(env.EnvironmentID)
		if environmentID == "" {
			continue
		}
		retireEnvironmentIDs[environmentID] = true
	}
	if len(retireEnvironmentIDs) > 0 {
		s.retireDeployEngines(retireEnvironmentIDs)
	}
}

func (s *Server) refreshDeploymentHeartbeatVerifier(deployPubKey string) {
	// Refresh signing public key if provided
	if deployPubKey != "" {
		for environmentID, engine := range s.deploymentEnginesSnapshot() {
			if err := engine.SetVerifierKey(deployPubKey); err != nil {
				slog.Error("deploy: failed to refresh signing public key", "environmentId", environmentID, "error", err)
			} else {
				slog.Info("deploy: signing public key refreshed from heartbeat", "environmentId", environmentID)
			}
		}
	}
}

func (s *Server) startDeploymentHeartbeatReleases(hbResp heartbeatResponse) {
	// `deployment.pendingReleases` is authoritative and complete when present.
	// The legacy top-level `pendingReleaseSeq` is a FALLBACK for a control
	// plane old enough not to send the structured list at all — it must never
	// be merged alongside it. Appending it unconditionally is what turned a
	// single pending release into two apply goroutines from one heartbeat
	// tick, and it is also mis-attributed: the seq gets filed under this
	// node's own cloud-init ENVIRONMENT_ID, so on a node hosting more than one
	// environment a release for environment B was also applied against
	// environment A's engine. claimJob cannot dedupe that — the job ids differ.
	pendingReleases := hbResp.Deployment.PendingReleases
	if pendingReleases == nil && hbResp.PendingReleaseSeq > 0 && s.config.EnvironmentID != "" {
		pendingReleases = []deploymentPendingReleaseResponse{{
			EnvironmentID: s.config.EnvironmentID,
			Seq:           hbResp.PendingReleaseSeq,
		}}
	}

	for _, pending := range pendingReleases {
		environmentID := strings.TrimSpace(pending.EnvironmentID)
		if environmentID == "" {
			continue
		}
		engine := s.ensureDeployEngine(environmentID)
		if engine == nil {
			continue
		}
		observed := engine.GetObserved()
		if pending.Seq <= observed.AppliedSeq {
			continue
		}
		slog.Info("deploy: pending release detected",
			"environmentId", environmentID,
			"pendingSeq", pending.Seq,
			"appliedSeq", observed.AppliedSeq)
		go func(environmentID string, seq int64, engine *deploy.Engine) {
			s.runDetachedDeploymentApply(environmentID, seq, engine)
		}(environmentID, pending.Seq, engine)
	}
}

func (s *Server) startDeploymentHeartbeatRouteConfigs(hbResp heartbeatResponse) {
	for _, pending := range hbResp.Deployment.PendingRouteConfigs {
		environmentID := strings.TrimSpace(pending.EnvironmentID)
		if environmentID == "" {
			continue
		}
		engine := s.ensureDeployEngine(environmentID)
		if engine == nil {
			continue
		}
		observed := engine.GetObserved()
		if pending.Revision <= observed.RoutingRevision {
			continue
		}
		slog.Info("deploy: pending route config detected",
			"environmentId", environmentID,
			"pendingRevision", pending.Revision,
			"observedRevision", observed.RoutingRevision)
		go func(environmentID string, revision int64, engine *deploy.Engine) {
			s.runDetachedDeploymentRouteApply(environmentID, revision, engine)
		}(environmentID, pending.Revision, engine)
	}
}
