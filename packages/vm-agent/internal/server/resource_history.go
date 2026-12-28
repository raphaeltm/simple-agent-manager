package server

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"path/filepath"
	"strings"
	"time"

	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/container"
	"github.com/workspace/vm-agent/internal/machine"
	"github.com/workspace/vm-agent/internal/resourcehistory"
)

const maxMachineUsageBytes = 4 << 10

type resourceHistoryObserver struct {
	server      *Server
	workspaceID string
}

func (o resourceHistoryObserver) RecordNetworkReport(r resourcehistory.NetworkReport) {
	if o.server != nil {
		if c := o.server.resourceHistoryCollector(o.workspaceID); c != nil {
			c.RecordNetworkReport(r)
		}
	}
}

func (o resourceHistoryObserver) RecordACPToolCall(toolCallID string, status string, kind string, toolName string, at time.Time) {
	if o.server == nil {
		return
	}
	if collector := o.server.resourceHistoryCollector(o.workspaceID); collector != nil {
		collector.RecordACPToolCall(toolCallID, status, kind, toolName, at)
	}
}

func (o resourceHistoryObserver) ReconcileACPToolCalls(at time.Time) {
	if o.server == nil {
		return
	}
	if collector := o.server.resourceHistoryCollector(o.workspaceID); collector != nil {
		collector.ReconcileACPToolCalls(at)
	}
}

func (s *Server) resourceHistoryObserverForWorkspace(workspaceID string) resourceHistoryObserver {
	return resourceHistoryObserver{server: s, workspaceID: strings.TrimSpace(workspaceID)}
}

func (s *Server) resourceHistoryCollector(workspaceID string) *resourcehistory.Collector {
	workspaceID = strings.TrimSpace(workspaceID)
	if workspaceID == "" {
		return nil
	}
	s.resourceHistoryMu.Lock()
	defer s.resourceHistoryMu.Unlock()
	return s.resourceHistories[workspaceID]
}

func (s *Server) ensureResourceHistoryForRuntime(runtime *WorkspaceRuntime) {
	if s == nil || s.config == nil || runtime == nil {
		return
	}
	// An Instant container has nobody to measure it: it does not see its own cgroup.
	if s.config.Role != config.RoleWorkspace && s.config.ResourceUsageURL == "" {
		return
	}
	workspaceID := strings.TrimSpace(runtime.ID)
	projectID := strings.TrimSpace(runtime.ProjectID)
	if workspaceID == "" || projectID == "" || strings.TrimSpace(s.config.ControlPlaneURL) == "" {
		return
	}
	metadata := resourcehistory.Attribution{
		ProjectID: projectID,
		SessionID: strings.TrimSpace(runtime.ChatSessionID),
		TaskID:    strings.TrimSpace(runtime.TaskID),
		Runtime:   "vm",
		AgentType: "",
		SkillID:   "",
		ProfileID: "",
	}

	// Check authoritative status under the lifecycle lock order (workspace then
	// telemetry). A stale runtime snapshot must not recreate a stopped collector.
	s.workspaceMu.RLock()
	current := s.workspaces[workspaceID]
	inactive := current == nil
	if current != nil {
		inactive = current.Status == "stopped" || current.Status == "evicted" || current.Status == "stopping"
	}
	s.resourceHistoryMu.Lock()
	s.workspaceMu.RUnlock()
	if inactive || s.historyShutdown || s.resourceHistoryStops[workspaceID] != nil {
		s.resourceHistoryMu.Unlock()
		return
	}
	if s.resourceHistories == nil {
		s.resourceHistories = make(map[string]*resourcehistory.Collector)
	}
	if existing := s.resourceHistories[workspaceID]; existing != nil {
		existing.UpdateAttribution(metadata)
		started := s.resourceHistoryStarted.Load()
		s.resourceHistoryMu.Unlock()
		if started {
			existing.Start(context.Background())
		}
		return
	}
	collector := resourcehistory.New(resourcehistory.Config{
		ControlPlaneURL: s.config.ControlPlaneURL,
		ProjectID:       projectID,
		WorkspaceID:     workspaceID,
		NodeID:          s.config.NodeID,
		SessionID:       metadata.SessionID,
		TaskID:          metadata.TaskID,
		AgentType:       metadata.AgentType,
		Runtime:         metadata.Runtime,
		SampleInterval:  s.config.ResourceHistorySampleInterval,
		ChunkInterval:   s.config.ResourceHistoryChunkInterval,
		UploadTimeout:   s.config.ResourceHistoryUploadTimeout,
		SpoolDir:        filepath.Join(s.config.ResourceHistorySpoolDir, sanitizeWorkspaceRuntimeID(workspaceID)),
		SpoolMaxBytes:   s.config.ResourceHistorySpoolMaxBytes,
		MaxSamples:      s.config.ResourceHistoryMaxSamples,
		ContainerID:     s.resourceHistoryContainerResolver(runtime.ContainerLabelValue),
		ReadCounters:    s.machineUsageReader(),
		OwnNetwork:      s.config.ResourceUsageURL != "" && machine.SlotHasOwnNetwork(),
		CallbackToken: func() string {
			return s.callbackTokenForWorkspace(workspaceID)
		},
		HTTPClient: config.NewControlPlaneClient(s.config.HTTPCallbackTimeout),
		Logger:     slog.Default(),
	})
	s.resourceHistories[workspaceID] = collector
	started := s.resourceHistoryStarted.Load()
	s.resourceHistoryMu.Unlock()
	if started {
		collector.Start(context.Background())
	}
}

func (s *Server) resourceHistoryContainerResolver(labelValue string) func(context.Context) (string, error) {
	labelValue = strings.TrimSpace(labelValue)
	if s == nil || s.config == nil || !s.config.ContainerMode {
		return nil
	}
	if labelValue == "" {
		labelValue = strings.TrimSpace(s.config.ContainerLabelValue)
	}
	discovery := container.NewDiscovery(container.Config{
		LabelKey:   s.config.ContainerLabelKey,
		LabelValue: labelValue,
		CacheTTL:   s.config.ContainerCacheTTL,
	})
	return func(ctx context.Context) (string, error) {
		return discovery.GetContainerIDContext(ctx)
	}
}

// machineUsageReader asks the service of a person's own machine, which alone sees the whole workspace:
// on Linux it is two containers, on a Mac every process of its user. Nil everywhere else.
func (s *Server) machineUsageReader() func(context.Context) (resourcehistory.Counters, error) {
	if s.config.ResourceUsageURL == "" {
		return nil
	}
	client := config.NewControlPlaneClient(s.config.HTTPCallbackTimeout)
	return func(ctx context.Context) (counters resourcehistory.Counters, err error) {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, s.config.ResourceUsageURL, nil)
		if err != nil {
			return counters, err
		}
		req.Header.Set("Authorization", "Bearer "+s.getCallbackToken())
		resp, err := client.Do(req)
		if err != nil {
			return counters, err
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			return counters, fmt.Errorf("the machine did not measure this workspace: status %d", resp.StatusCode)
		}
		return counters, json.NewDecoder(io.LimitReader(resp.Body, maxMachineUsageBytes)).Decode(&counters)
	}
}

func (s *Server) updateResourceHistoryAttribution(workspaceID, projectID, sessionID, taskID string) {
	workspaceID = strings.TrimSpace(workspaceID)
	if workspaceID == "" {
		return
	}
	var snapshot *WorkspaceRuntime
	s.workspaceMu.Lock()
	if rt, ok := s.workspaces[workspaceID]; ok {
		if strings.TrimSpace(projectID) != "" {
			rt.ProjectID = strings.TrimSpace(projectID)
		}
		if strings.TrimSpace(sessionID) != "" {
			rt.ChatSessionID = strings.TrimSpace(sessionID)
		}
		if strings.TrimSpace(taskID) != "" {
			rt.TaskID = strings.TrimSpace(taskID)
		}
		runtimeCopy := *rt
		snapshot = &runtimeCopy
	}
	s.workspaceMu.Unlock()
	if snapshot != nil {
		s.ensureResourceHistoryForRuntime(snapshot)
	}
}

func (s *Server) stopResourceHistoryForWorkspace(workspaceID string, ctx context.Context) {
	workspaceID = strings.TrimSpace(workspaceID)
	if workspaceID == "" {
		return
	}
	s.resourceHistoryMu.Lock()
	if done := s.resourceHistoryStops[workspaceID]; done != nil {
		s.resourceHistoryMu.Unlock()
		if ctx == nil {
			ctx = context.Background()
		}
		select {
		case <-done:
		case <-ctx.Done():
		}
		return
	}
	if s.resourceHistoryStops == nil {
		s.resourceHistoryStops = make(map[string]chan struct{})
	}
	done := make(chan struct{})
	s.resourceHistoryStops[workspaceID] = done
	collector := s.resourceHistories[workspaceID]
	s.resourceHistoryMu.Unlock()
	defer func() {
		s.resourceHistoryMu.Lock()
		delete(s.resourceHistories, workspaceID)
		close(done)
		s.resourceHistoryMu.Unlock()
	}()
	if collector != nil {
		if ctx == nil {
			ctx = context.Background()
		}
		deadline := s.config.ResourceHistoryUploadTimeout
		if deadline <= 0 {
			deadline = 10 * time.Second
		}
		stopCtx, cancel := context.WithTimeout(ctx, deadline)
		defer cancel()
		collector.Stop(stopCtx)
	}
}

func (s *Server) startAllResourceHistoryCollectors() {
	s.resourceHistoryMu.Lock()
	s.historyShutdown = false
	s.resourceHistoryMu.Unlock()
	s.workspaceMu.RLock()
	runtimes := make([]*WorkspaceRuntime, 0, len(s.workspaces))
	for _, rt := range s.workspaces {
		runtimeCopy := *rt
		runtimes = append(runtimes, &runtimeCopy)
	}
	s.workspaceMu.RUnlock()
	for _, rt := range runtimes {
		s.ensureResourceHistoryForRuntime(rt)
	}
}

func (s *Server) stopAllResourceHistoryCollectors(ctx context.Context) {
	s.resourceHistoryMu.Lock()
	s.historyShutdown = true
	collectors := s.resourceHistories
	s.resourceHistories = make(map[string]*resourcehistory.Collector)
	s.resourceHistoryMu.Unlock()
	for workspaceID, collector := range collectors {
		if collector != nil {
			collector.Stop(ctx)
			slog.Info("Resource history collector stopped", "workspace", workspaceID)
		}
	}
}

// resetResourceHistoryAfterReprovision is called only after an explicit restart
// has been admitted. Never clear ownership while a final flush is still running.
func (s *Server) resetResourceHistoryAfterReprovision(workspaceID string) {
	s.resourceHistoryMu.Lock()
	defer s.resourceHistoryMu.Unlock()
	if done := s.resourceHistoryStops[workspaceID]; done != nil {
		select {
		case <-done:
			delete(s.resourceHistoryStops, workspaceID)
		default:
		}
	}
}
