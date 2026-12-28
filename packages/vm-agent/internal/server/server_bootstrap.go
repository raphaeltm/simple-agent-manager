package server

import (
	"log/slog"
	"strings"

	"github.com/workspace/vm-agent/internal/acp"
	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/container"
	"github.com/workspace/vm-agent/internal/eventstore"
	"github.com/workspace/vm-agent/internal/ports"
)

// SetBootLog wires a boot-log reporter into the ACP gateway config so that
// agent errors (crashes, stderr) are reported to the control plane.
func (s *Server) SetBootLog(reporter acp.BootLogReporter) {
	s.acpConfig.BootLog = reporter
}

// GetBootLogBroadcaster returns the broadcaster for a specific workspace.
// For the boot-time bootstrap path, use the server's configured WorkspaceID.
// Wire this into the bootlog.Reporter via SetBroadcaster() to enable real-time
// log delivery during bootstrap/provisioning.
// GetEventStore returns the event store for external use (e.g., provisioning logging).
func (s *Server) GetEventStore() *eventstore.Store {
	return s.eventStore
}

func (s *Server) GetBootLogBroadcaster() *BootLogBroadcaster {
	if s.config.WorkspaceID == "" || s.bootLogBroadcasters == nil {
		return nil
	}
	return s.bootLogBroadcasters.GetOrCreate(s.config.WorkspaceID)
}

// GetBootLogBroadcasterForWorkspace returns the broadcaster for a specific workspace ID.
// Used by on-demand workspace provisioning to get a workspace-specific broadcaster.
func (s *Server) GetBootLogBroadcasterForWorkspace(workspaceID string) *BootLogBroadcaster {
	if workspaceID == "" || s.bootLogBroadcasters == nil {
		return nil
	}
	return s.bootLogBroadcasters.GetOrCreate(workspaceID)
}

// UpdateAfterBootstrap propagates bootstrap-discovered state (callback token,
// container user, etc.) to subsystems that were created before bootstrap ran,
// and signals that bootstrap is complete.
//
// The server is created before bootstrap so that /health and /boot-log/ws are
// available during provisioning. This means the ACP gateway
// config are initially constructed with empty values for fields that bootstrap
// populates (e.g. ContainerUser, CallbackToken). This method back-fills them.
func (s *Server) UpdateAfterBootstrap(cfg *config.Config) {
	// Propagate callback token to error reporter.
	s.errorReporter.SetToken(cfg.CallbackToken)

	// Refresh per-workspace message reporter tokens from workspace runtime
	// state. Do not propagate node-level fallback tokens to reporters.
	s.setTokenAllReporters()

	// Update ACP gateway config with the callback token. In a machine slot the start-up value is
	// the slot secret, which must never become a session host's token (slot_workspace_token.go).
	startupToken := bootWorkspaceStartupToken(cfg)
	s.acpConfig.CallbackToken = startupToken

	// Propagate the detected devcontainer user to the ACP
	// gateway config. Bootstrap detects the container user (e.g. "node") via
	// devcontainer read-configuration / metadata / docker exec fallback, but
	// this happens after server.New() has already captured an empty value.
	if detectedUser := strings.TrimSpace(cfg.ContainerUser); detectedUser != "" {
		if strings.TrimSpace(s.config.ContainerUser) == "" {
			s.config.ContainerUser = detectedUser
		}
		if s.acpConfig.ContainerUser == "" {
			s.acpConfig.ContainerUser = detectedUser
		}
		slog.Info("Propagated bootstrap container user", "user", detectedUser)
	}

	// Update workspace runtime with the callback token. A slot has no start-up workspace token, and
	// its runtime may already hold the token kept from its last run (initializeBootWorkspace): this
	// must not overwrite that one.
	if startupToken != "" {
		s.workspaceMu.Lock()
		if ws, ok := s.workspaces[cfg.WorkspaceID]; ok {
			ws.CallbackToken = startupToken
		}
		s.workspaceMu.Unlock()
	}

	s.bootstrapComplete.Store(true)

	// Start port scanner for the boot-time workspace now that the container is available.
	if cfg.WorkspaceID != "" {
		s.StartPortScanner(cfg.WorkspaceID)
	}

	// Notify WebSocket clients that bootstrap is complete.
	if s.config.WorkspaceID != "" {
		if broadcaster := s.bootLogBroadcasters.Get(s.config.WorkspaceID); broadcaster != nil {
			broadcaster.MarkComplete()
		}
	}
}

// StartPortScanner starts port scanning for a workspace if enabled.
// Called after bootstrap completes and the container is available.
func (s *Server) StartPortScanner(workspaceID string) {
	if !s.config.PortScanEnabled || !s.config.ContainerMode || s.config.IsStandaloneMode() {
		return
	}

	// A new provision/rebuild may have changed the container label. Preserve
	// scanner startup's existing behavior of replacing its discovery cache.
	s.portScannerMu.Lock()
	delete(s.portDiscoveries, workspaceID)
	s.portScannerMu.Unlock()

	// Scanning and forwarding must resolve the same workspace-owned container,
	// including when discovery is recreated after a restart.
	wsDiscovery, err := s.workspacePortDiscovery(workspaceID)
	if err != nil {
		slog.Info("Port scanner: workspace container route unavailable", "workspaceId", workspaceID, "error", err)
		return
	}

	// Resolve container ID for scanning — if not available yet, the scanner
	// will lazily resolve it on each tick via the ContainerResolver callback.
	var containerID string
	if wsDiscovery != nil {
		if id, err := wsDiscovery.GetContainerID(); err == nil {
			containerID = id
		} else {
			slog.Info("Port scanner: container not yet available, will resolve lazily", "workspaceId", workspaceID, "error", err)
		}
	}

	baseDomain := config.DeriveBaseDomain(s.config.ControlPlaneURL)
	excludePorts := ports.ParseExcludePorts(s.config.PortScanExclude)
	// Merge with defaults
	for port := range ports.DefaultExcludePorts() {
		excludePorts[port] = true
	}

	// Build a container resolver for lazy resolution when container isn't ready yet.
	var containerResolver ports.ContainerResolver
	if wsDiscovery != nil {
		containerResolver = func() (string, error) {
			return wsDiscovery.GetContainerID()
		}
	}

	scanner := ports.NewScanner(ports.ScannerConfig{
		Enabled:           true,
		Interval:          s.config.PortScanInterval,
		ExcludePorts:      excludePorts,
		EphemeralMin:      s.config.PortScanEphemeralMin,
		BaseDomain:        baseDomain,
		WorkspaceID:       workspaceID,
		ContainerID:       containerID,
		ContainerResolver: containerResolver,
		EventEmitter: func(eventType, message string, detail map[string]interface{}) {
			s.appendNodeEvent(workspaceID, "info", eventType, message, detail)
		},
	})

	s.portScannerMu.Lock()
	// Stop existing scanner if any
	if existing, ok := s.portScanners[workspaceID]; ok {
		existing.Stop()
	}
	if s.portScanners == nil {
		s.portScanners = make(map[string]*ports.Scanner)
	}
	s.portScanners[workspaceID] = scanner
	// Store per-workspace discovery so port proxy can resolve the correct bridge IP.
	if wsDiscovery != nil {
		if s.portDiscoveries == nil {
			s.portDiscoveries = make(map[string]*container.Discovery)
		}
		s.portDiscoveries[workspaceID] = wsDiscovery
	}
	s.portScannerMu.Unlock()

	scanner.Start()
	slog.Info("Port scanner started", "workspaceId", workspaceID, "interval", s.config.PortScanInterval)
}

// stopPortScanner stops the port scanner for a workspace.
func (s *Server) stopPortScanner(workspaceID string) {
	s.portScannerMu.Lock()
	scanner, ok := s.portScanners[workspaceID]
	if ok {
		delete(s.portScanners, workspaceID)
	}
	delete(s.portDiscoveries, workspaceID)
	s.portScannerMu.Unlock()

	if scanner != nil {
		scanner.Stop()
		slog.Info("Port scanner stopped", "workspaceId", workspaceID)
	}
}

// stopAllPortScanners stops all active port scanners.
func (s *Server) stopAllPortScanners() {
	s.portScannerMu.Lock()
	scanners := make(map[string]*ports.Scanner, len(s.portScanners))
	for k, v := range s.portScanners {
		scanners[k] = v
	}
	s.portScanners = make(map[string]*ports.Scanner)
	s.portDiscoveries = make(map[string]*container.Discovery)
	s.portScannerMu.Unlock()

	for wsID, scanner := range scanners {
		scanner.Stop()
		slog.Info("Port scanner stopped", "workspaceId", wsID)
	}
}
