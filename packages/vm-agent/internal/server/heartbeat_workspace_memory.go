package server

import (
	"context"
	"log/slog"
	"strings"
	"time"

	"github.com/workspace/vm-agent/internal/sysinfo"
)

type workspaceMemoryMetric struct {
	WorkspaceID      string  `json:"workspaceId"`
	MemoryUsageBytes uint64  `json:"memoryUsageBytes"`
	MemoryLimitBytes uint64  `json:"memoryLimitBytes,omitempty"`
	MemoryPercent    float64 `json:"memoryPercent,omitempty"`
	ContainerID      string  `json:"containerId,omitempty"`
	ContainerName    string  `json:"containerName,omitempty"`
	CollectedAt      string  `json:"collectedAt,omitempty"`
}

// Docker stats --no-stream waits for two samples, normally just over two seconds.
// HeartbeatDockerStatsTimeout covers discovery plus sampling; keep the default
// above that latency while preserving a bounded, optional telemetry path.
func (s *Server) collectWorkspaceMemoryMetrics() []workspaceMemoryMetric {
	if s == nil || s.config == nil || !s.config.ContainerMode {
		return nil
	}
	limit := s.config.HeartbeatWorkspaceMetricsMaxContainers
	if limit <= 0 {
		slog.Info("Heartbeat workspace memory collection disabled", "maxContainers", limit)
		return nil
	}

	labelValueToWorkspace := make(map[string]string, limit)
	labelValues := make([]string, 0, limit)
	s.workspaceMu.RLock()
	for _, runtime := range s.workspaces {
		if runtime == nil || !workspaceRuntimeReportsAdmissionMetrics(runtime.Status) {
			continue
		}
		labelValue := strings.TrimSpace(runtime.ContainerLabelValue)
		if labelValue == "" {
			slog.Warn("Heartbeat workspace memory stats unavailable", "reason", "missing workspace container label", "workspaceId", runtime.ID)
			continue
		}
		labelValueToWorkspace[labelValue] = runtime.ID
		labelValues = append(labelValues, labelValue)
		if len(labelValues) > limit {
			break
		}
	}
	s.workspaceMu.RUnlock()
	if len(labelValues) > limit {
		slog.Warn("Heartbeat workspace memory stats unavailable", "reason", "workspace count exceeds container bound", "maxContainers", limit)
		return nil
	}
	if len(labelValues) == 0 {
		return nil
	}

	stats, err := sysinfo.CollectDockerContainerStatsForLabelsBounded(
		context.Background(),
		sysinfo.DockerContainerStatsOptions{
			Timeout:        s.config.HeartbeatDockerStatsTimeout,
			MaxContainers:  limit,
			MaxOutputBytes: s.config.HeartbeatWorkspaceMetricsMaxOutputBytes,
		},
		s.config.ContainerLabelKey,
		labelValues,
	)
	if err != nil {
		slog.Warn("Heartbeat workspace memory stats unavailable", "error", err, "timeout", s.config.HeartbeatDockerStatsTimeout, "workspaceCount", len(labelValues))
		return nil
	}

	if len(stats) == 0 {
		slog.Warn("Heartbeat workspace memory stats unavailable", "reason", "no matching running workspace containers", "workspaceCount", len(labelValues))
	}

	return workspaceMemoryMetricsForStats(stats, labelValueToWorkspace)
}

func workspaceMemoryMetricsForStats(stats map[string]sysinfo.DockerContainerStats, labelValueToWorkspace map[string]string) []workspaceMemoryMetric {
	result := make([]workspaceMemoryMetric, 0, len(stats))
	for _, stat := range stats {
		workspaceID := labelValueToWorkspace[stat.LabelValue]
		if workspaceID == "" {
			continue
		}
		result = append(result, workspaceMemoryMetric{
			WorkspaceID:      workspaceID,
			MemoryUsageBytes: stat.MemoryUsageBytes,
			MemoryLimitBytes: stat.MemoryLimitBytes,
			MemoryPercent:    stat.MemoryPercent,
			ContainerID:      stat.ID,
			ContainerName:    stat.Name,
			CollectedAt:      stat.CollectedAt.Format(time.RFC3339Nano),
		})
	}
	return result
}

func workspaceRuntimeReportsAdmissionMetrics(status string) bool {
	switch strings.ToLower(strings.TrimSpace(status)) {
	case "running", "creating", "recovery":
		return true
	default:
		return false
	}
}
