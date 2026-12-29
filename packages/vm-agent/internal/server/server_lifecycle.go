package server

import (
	"context"
	"log/slog"

	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/resourcemon"
)

// Start starts the HTTP listeners: the main listener (plain HTTP or TLS based
// on config) and, when enabled, the loopback tunnel listener.
func (s *Server) Start() error {
	s.startWorkspaceDeletionReconciler()
	s.startNodeHealthReporter()
	s.startAcpHeartbeatReporter()
	s.startResourceGuard()
	s.startWorkspaceNetworkListener()
	s.resourceHistoryStarted.Store(true)
	s.startAllResourceHistoryCollectors()

	// Start error reporter background flush
	s.errorReporter.Start()

	return s.serveListeners()
}

func (s *Server) startResourceGuard() {
	// Workspace eviction observes host PSI and Docker. Standalone/Instant
	// runtimes have no Docker daemon; deployment nodes have a separate lifecycle.
	if s.config == nil || s.config.Role != config.RoleWorkspace || s.resourceGuard == nil {
		return
	}
	if err := s.resourceGuard.Start(context.Background()); err != nil {
		slog.Warn("Resource guard failed to start", "error", err)
		return
	}
	if s.resourceEviction != nil {
		// Reap helpers a crashed agent left behind before any new capture can create
		// one: the reaper removes every helper, so it must not race a live capture.
		go func() {
			reapCtx, cancel := context.WithTimeout(context.Background(), s.config.EvictionSnapshotTimeout)
			if err := s.reapSnapshotHelpers(reapCtx, ""); err != nil {
				slog.Warn("Startup snapshot helper reap failed; workspace deletion reaps per workspace", "error", err)
			}
			cancel()
			if err := s.resourceEviction.Start(context.Background()); err != nil {
				slog.Warn("Resource eviction controller failed to start", "error", err)
			}
		}()
		return
	}
	go func() {
		for {
			select {
			case <-s.done:
				return
			case event, ok := <-s.resourceGuard.PressureEvents():
				if !ok {
					return
				}
				s.logResourcePressureEvent(event)
			}
		}
	}()
}

func (s *Server) logResourcePressureEvent(event resourcemon.PressureEvent) {
	attrs := []any{
		"type", event.Type,
		"level", event.Level,
		"workspaceId", event.WorkspaceID,
		"containerId", event.ContainerID,
		"containerName", event.ContainerName,
	}
	if event.Memory != nil {
		attrs = append(attrs,
			"someAvg10", event.Memory.Some.Avg10,
			"someAvg60", event.Memory.Some.Avg60,
			"fullAvg10", event.Memory.Full.Avg10,
			"fullAvg60", event.Memory.Full.Avg60,
		)
	}
	if event.Level == resourcemon.PressureLevelCritical {
		slog.Warn(event.Message, attrs...)
		return
	}
	if event.Level == resourcemon.PressureLevelWarning {
		slog.Info(event.Message, attrs...)
	}
}

// StopAllWorkspacesAndSessions transitions all local workloads to stopped state.
// This is invoked during node shutdown to ensure no child workloads are left active.
func (s *Server) StopAllWorkspacesAndSessions() {
	s.workspaceMu.Lock()
	workspaceIDs := make([]string, 0, len(s.workspaces))
	for id, runtime := range s.workspaces {
		runtime.Status = "stopped"
		runtime.UpdatedAt = nowUTC()
		workspaceIDs = append(workspaceIDs, id)
	}
	s.workspaceMu.Unlock()

	if s.remembersSessions() {
		s.beginEndingAgents()
	}
	for _, workspaceID := range workspaceIDs {
		if s.remembersSessions() {
			s.endAgentsUntilNextStart(workspaceID)
			continue
		}
		if s.agentSessions != nil {
			sessions := s.agentSessions.List(workspaceID)
			for _, session := range sessions {
				_, _ = s.agentSessions.Stop(workspaceID, session.ID)
				s.stopSessionHost(workspaceID, session.ID)
			}
		}

		s.stopSessionHostsForWorkspace(workspaceID)
		s.appendNodeEvent(workspaceID, "info", "workspace.stopped", "Workspace stopped due to node shutdown", map[string]interface{}{
			"reason": "node_shutdown",
		})
	}
}
