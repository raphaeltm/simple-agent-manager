package server

import "log/slog"

func (s *Server) enrichNodeHeartbeatMetrics(payload map[string]interface{}) {
	// Enrich heartbeat with lightweight system metrics. Workspace container
	// memory is optional, bounded, and omitted when discovery or Docker stats
	// cannot complete within its configured timeout.
	if s.sysInfoCollector != nil {
		if quick, err := s.sysInfoCollector.CollectQuick(); err == nil {
			metrics := map[string]interface{}{
				"cpuLoadAvg1":   quick.CPULoadAvg1,
				"memoryPercent": quick.MemoryPercent,
				"diskPercent":   quick.DiskPercent,
			}
			if workspaceMemory := s.collectWorkspaceMemoryMetrics(); len(workspaceMemory) > 0 {
				metrics["workspaceMemory"] = workspaceMemory
			}
			payload["metrics"] = metrics
		} else {
			slog.Warn("Heartbeat metrics collection failed", "error", err)
		}
	}

}
