package server

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"runtime"
	"strings"

	"github.com/workspace/vm-agent/internal/sysinfo"
)

func workspaceCreateConflict(runtime *WorkspaceRuntime, repository, branch, devcontainerConfigName string, lightweight bool) string {
	if runtime == nil {
		return ""
	}
	if runtime.Repository != "" && repository != "" && runtime.Repository != repository {
		return "workspace already exists with a different repository"
	}
	if runtime.Branch != "" && branch != "" && runtime.Branch != branch {
		return "workspace already exists with a different branch"
	}
	if runtime.DevcontainerConfigName != "" && devcontainerConfigName != "" && runtime.DevcontainerConfigName != devcontainerConfigName {
		return "workspace already exists with a different devcontainer config"
	}
	if runtime.Lightweight != lightweight {
		return "workspace already exists with a different workspace profile"
	}
	return ""
}

func (s *Server) maybeHandleDuplicateWorkspaceCreate(w http.ResponseWriter, workspaceID, repository, branch, devcontainerConfigName string, lightweight bool) bool {
	s.workspaceMu.RLock()
	runtime, ok := s.workspaces[workspaceID]
	if !ok {
		s.workspaceMu.RUnlock()
		return false
	}

	status := runtime.Status
	provisioningActive := runtime.ProvisioningActive
	conflict := workspaceCreateConflict(runtime, repository, branch, devcontainerConfigName, lightweight)
	s.workspaceMu.RUnlock()

	if conflict != "" {
		writeJSON(w, http.StatusConflict, map[string]interface{}{
			"error":       "workspace_conflict",
			"message":     conflict,
			"workspaceId": workspaceID,
			"status":      status,
		})
		return true
	}

	if provisioningActive || status == "running" || status == "recovery" {
		statusCode := http.StatusOK
		if provisioningActive {
			statusCode = http.StatusAccepted
		}
		slog.Warn("Workspace creation replay accepted idempotently",
			"workspace", workspaceID,
			"status", status,
			"provisioningActive", provisioningActive)
		writeJSON(w, statusCode, map[string]interface{}{
			"workspaceId": workspaceID,
			"status":      status,
		})
		return true
	}

	if status == "creating" {
		return false
	}

	writeJSON(w, http.StatusConflict, map[string]interface{}{
		"error":       "workspace_not_creatable",
		"message":     "Workspace cannot be created from current state: " + status,
		"workspaceId": workspaceID,
		"status":      status,
	})
	return true
}

// resourceDiagnostics holds the result of a post-timeout resource check.
type resourceDiagnostics struct {
	Metrics      *sysinfo.QuickMetrics `json:"metrics"`
	NumCPU       int                   `json:"numCpu"`
	CPUPerCore   float64               `json:"cpuPerCore"`
	CPUSaturated bool                  `json:"cpuSaturated"`
	MemExhausted bool                  `json:"memExhausted"`
	DiskFull     bool                  `json:"diskFull"`
	Message      string                `json:"message"`
}

// buildTimeoutDiagnostics enriches a timeout error with resource usage information.
// If the error is not a deadline exceeded or sysinfo collection fails, it returns
// the original error message unchanged and nil diagnostics.
func (s *Server) buildTimeoutDiagnostics(err error) (string, *resourceDiagnostics) {
	if !errors.Is(err, context.DeadlineExceeded) {
		return err.Error(), nil
	}

	metrics, collectErr := s.sysInfoCollector.CollectQuick()
	if collectErr != nil {
		slog.Warn("Failed to collect resource diagnostics after timeout",
			"error", collectErr,
		)
		return err.Error(), nil
	}

	numCPU := runtime.NumCPU()
	cpuPerCore := 0.0
	if numCPU > 0 {
		cpuPerCore = metrics.CPULoadAvg1 / float64(numCPU)
	}

	diag := &resourceDiagnostics{
		Metrics:      metrics,
		NumCPU:       numCPU,
		CPUPerCore:   cpuPerCore,
		CPUSaturated: cpuPerCore > s.config.DiagCPUSaturationThreshold,
		MemExhausted: metrics.MemoryPercent > s.config.DiagMemExhaustedThreshold,
		DiskFull:     metrics.DiskPercent > s.config.DiagDiskFullThreshold,
	}

	var msg strings.Builder
	fmt.Fprintf(&msg, "Workspace build timed out. Resource diagnostics: CPU load %.1f (%.1fx per core on %d cores), memory %.0f%% used, disk %.0f%% used.",
		metrics.CPULoadAvg1, cpuPerCore, numCPU, metrics.MemoryPercent, metrics.DiskPercent)

	var constraints []string
	if diag.CPUSaturated {
		constraints = append(constraints, "CPU")
	}
	if diag.MemExhausted {
		constraints = append(constraints, "memory")
	}
	if diag.DiskFull {
		constraints = append(constraints, "disk")
	}

	if len(constraints) > 0 {
		fmt.Fprintf(&msg, " The VM appears %s constrained — try using a larger VM size for this project.", strings.Join(constraints, " and "))
	}

	diag.Message = msg.String()
	return diag.Message, diag
}
