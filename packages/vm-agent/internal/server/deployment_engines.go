package server

import (
	"context"
	"log/slog"
	"path/filepath"
	"strings"
	"time"

	"github.com/workspace/vm-agent/internal/deploy"
)

// SetDeployEngine wires the deployment engine into the server for heartbeat reporting
// and pull-based release channel. Only used in deployment mode.
func (s *Server) SetDeployEngine(engine *deploy.Engine) {
	if engine == nil {
		return
	}
	s.deployMu.Lock()
	defer s.deployMu.Unlock()
	s.deployEngines[engine.EnvironmentID()] = engine
}

// SetDeployVerifier configures the signing verifier used by deployment engines
// discovered after startup from heartbeat placement responses.
func (s *Server) SetDeployVerifier(verifier *deploy.Verifier) {
	s.deployMu.Lock()
	defer s.deployMu.Unlock()
	s.deployVerifier = verifier
}

func (s *Server) deploymentEnginesSnapshot() map[string]*deploy.Engine {
	s.deployMu.Lock()
	defer s.deployMu.Unlock()
	snapshot := make(map[string]*deploy.Engine, len(s.deployEngines))
	for envID, engine := range s.deployEngines {
		snapshot[envID] = engine
	}
	return snapshot
}

func (s *Server) ensureDeployEngine(environmentID string) *deploy.Engine {
	return s.getOrCreateDeployEngine(environmentID, true)
}

// Teardown needs canonical lifecycle locking but must not run discovery network
// reconciliation before its request-owned teardown budget starts.
func (s *Server) ensureDeployEngineForTeardown(environmentID string) *deploy.Engine {
	return s.getOrCreateDeployEngine(environmentID, false)
}

func (s *Server) getOrCreateDeployEngine(environmentID string, reconcile bool) *deploy.Engine {
	environmentID = strings.TrimSpace(environmentID)
	if environmentID == "" {
		return nil
	}

	s.deployMu.Lock()
	if engine := s.deployEngines[environmentID]; engine != nil {
		s.deployMu.Unlock()
		return engine
	}
	verifier := s.deployVerifier
	s.deployMu.Unlock()

	disk, err := deploy.NewDiskState(filepath.Join(s.config.DeployBaseDir, deploy.SafeEnvironmentFilePart(environmentID)))
	if err != nil {
		slog.Error("deploy: failed to initialize environment disk state", "environmentId", environmentID, "error", err)
		return nil
	}

	engine := deploy.NewEngine(disk, verifier, deploy.EngineConfig{
		EnvironmentID:      environmentID,
		NodeID:             s.config.NodeID,
		ControlPlaneURL:    s.config.ControlPlaneURL,
		CallbackToken:      s.getCallbackToken(),
		ComposeCmd:         s.config.DeployComposeCmd,
		ComposeProjectName: "sam-env-" + deploy.SafeEnvironmentFilePart(environmentID),
		HealthTimeout:      s.config.DeployHealthTimeout,
		HTTPClient: deploy.NewArtifactHTTPClient(deploy.ArtifactHTTPClientConfig{
			DialTimeout:           s.config.DeployArtifactDialTimeout,
			TLSHandshakeTimeout:   s.config.DeployArtifactTLSHandshakeTimeout,
			ResponseHeaderTimeout: s.config.DeployArtifactResponseHeaderTimeout,
		}),
		ArtifactIdleTimeout:         s.config.DeployArtifactIdleTimeout,
		ApplyProgress:               s.persistApplyProgress,
		ApplyLiveness:               s.signalApplyLiveness,
		ComposeOutputRetentionBytes: s.config.ComposeOutputRetentionBytes,
		ACMEEmail:                   s.config.DeployACMEEmail,
		ACMECA:                      s.config.DeployACMECA,
		AppIngressLoopbackPort:      s.config.AppIngressLoopbackPort(),
	})

	if reconcile {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
		if err := engine.ReconcileOnStart(ctx); err != nil {
			slog.Error("deploy: reconcile environment on discovery failed", "environmentId", environmentID, "error", err)
		}
		cancel()
	}

	s.deployMu.Lock()
	defer s.deployMu.Unlock()
	if existing := s.deployEngines[environmentID]; existing != nil {
		return existing
	}
	s.deployEngines[environmentID] = engine
	return engine
}

func (s *Server) retireDeployEngines(retireEnvironmentIDs map[string]bool) {
	if len(retireEnvironmentIDs) == 0 {
		return
	}

	s.deployMu.Lock()
	if s.deployRetiring == nil {
		s.deployRetiring = make(map[string]bool)
	}
	var retired []struct {
		environmentID string
		engine        *deploy.Engine
	}
	for environmentID, engine := range s.deployEngines {
		if !retireEnvironmentIDs[environmentID] || s.deployRetiring[environmentID] {
			continue
		}
		s.deployRetiring[environmentID] = true
		retired = append(retired, struct {
			environmentID string
			engine        *deploy.Engine
		}{environmentID: environmentID, engine: engine})
	}
	s.deployMu.Unlock()

	for _, item := range retired {
		go func(environmentID string, engine *deploy.Engine) {
			ctx, cancel := context.WithTimeout(context.Background(), s.deployTeardownTimeout())
			defer cancel()
			if err := engine.Teardown(ctx); err != nil {
				s.deployMu.Lock()
				delete(s.deployRetiring, environmentID)
				s.deployMu.Unlock()
				slog.Error("deploy: retired environment teardown failed", "environmentId", environmentID, "error", err)
				return
			}
			s.deployMu.Lock()
			if s.deployRetiring[environmentID] && s.deployEngines[environmentID] == engine {
				delete(s.deployEngines, environmentID)
			}
			delete(s.deployRetiring, environmentID)
			s.deployMu.Unlock()
			slog.Info("deploy: retired environment teardown complete", "environmentId", environmentID)
		}(item.environmentID, item.engine)
	}
}
