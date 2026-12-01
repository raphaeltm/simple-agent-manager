package server

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/deploy"
)

func (s *Server) handleTeardownDeploymentEnvironment(w http.ResponseWriter, r *http.Request) {
	if !s.requireNodeManagementAuth(w, r, "") {
		return
	}
	if s.config == nil || s.config.Role != config.RoleDeployment {
		writeError(w, http.StatusConflict, "node is not a deployment node")
		return
	}

	environmentID := strings.TrimSpace(r.PathValue("environmentId"))
	if environmentID == "" {
		writeError(w, http.StatusBadRequest, "environmentId is required")
		return
	}

	s.deployMu.Lock()
	engine := s.deployEngines[environmentID]
	s.deployMu.Unlock()
	ctx, cancel := context.WithTimeout(r.Context(), s.deployTeardownTimeout())
	defer cancel()
	if engine == nil {
		// Missing memory is not proof: a compose project survives an agent restart.
		err := deploy.CheckComposeProjectAbsent(ctx, s.config.DeployComposeCmd, "sam-env-"+deploy.SafeEnvironmentFilePart(environmentID))
		if err != nil {
			status := http.StatusInternalServerError
			if errors.Is(err, deploy.ErrComposeProjectHasContainers) {
				status = http.StatusConflict
			}
			writeError(w, status, err.Error())
			return
		}
	} else if err := engine.Teardown(ctx); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}

	s.deployMu.Lock()
	if s.deployEngines[environmentID] == engine {
		delete(s.deployEngines, environmentID)
	}
	delete(s.deployRetiring, environmentID)
	s.deployMu.Unlock()

	writeJSON(w, http.StatusOK, map[string]string{
		"environmentId": environmentID,
		"status":        "torn_down",
	})
}

func (s *Server) deployTeardownTimeout() time.Duration {
	if s.config != nil && s.config.DeployTeardownTimeout > 0 {
		return s.config.DeployTeardownTimeout
	}
	return config.DefaultDeployTeardownTimeout
}
