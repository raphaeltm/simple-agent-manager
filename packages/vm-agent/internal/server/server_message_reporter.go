package server

import (
	"log/slog"
	"path/filepath"
	"strings"

	"github.com/workspace/vm-agent/internal/acp"
	"github.com/workspace/vm-agent/internal/messagereport"
)

// getOrCreateReporter returns the per-workspace message reporter, creating one
// if it doesn't exist yet. This handles both auto-provisioned nodes (reporter
// created at boot) and manually provisioned nodes (late-initialized here).
// Returns nil if creation fails (errors are logged, not propagated).
//
// Uses double-checked locking to avoid holding messageReportersMu during
// disk I/O (SQLite open + migration).
func (s *Server) getOrCreateReporter(workspaceID, projectID, chatSessionID string) *messagereport.Reporter {
	// State transitions and membership use nodeCallbackMu → messageReportersMu.
	s.nodeCallbackMu.Lock()
	// Fast path: reporter already exists (read-only check).
	s.messageReportersMu.RLock()
	if r, ok := s.messageReporters[workspaceID]; ok {
		s.messageReportersMu.RUnlock()
		defer s.nodeCallbackMu.Unlock()
		if s.controlPlaneCallbacksStopped() {
			r.PauseNodeCallbacks()
			return r
		}
		// The boot-time reporter is created before the workspace callback token
		// is available, and standalone mode never runs bootstrap's
		// setTokenAllReporters. Refresh the token from the workspace runtime on
		// access so the reporter can authenticate its message POSTs (otherwise
		// it fails with "no auth token" and chat messages never persist).
		if token := s.workspaceCallbackToken(workspaceID); token != "" {
			r.SetToken(token)
		}
		return r
	}
	s.messageReportersMu.RUnlock()
	s.nodeCallbackMu.Unlock()

	// Message persistence uses workspace-scoped endpoints. A node-scoped
	// fallback token is intentionally not accepted here because the API rejects
	// it and permanent 403s would discard chat messages.
	token := s.workspaceCallbackToken(workspaceID)

	// Slow path: create reporter outside the lock (disk I/O).
	cfg := messagereport.LoadConfigFromEnv()
	cfg.OnAuthRenewalWaitExceeded = s.reportMessagePersistencePaused
	cfg.ProjectID = projectID
	cfg.SessionID = chatSessionID
	cfg.WorkspaceID = workspaceID
	cfg.Endpoint = s.config.ControlPlaneURL

	dbPath := messageReporterDBPath(s.config.PersistenceDBPath, workspaceID)
	msgDB, err := openSQLiteDB(dbPath)
	if err != nil {
		slog.Error("Failed to open message reporter DB", "workspaceId", workspaceID, "error", err)
		return nil
	}

	reporter, err := messagereport.New(msgDB, cfg)
	if err != nil {
		slog.Error("Failed to create message reporter", "workspaceId", workspaceID, "error", err)
		msgDB.Close()
		return nil
	}
	if reporter == nil {
		// No project/session context — intentional no-op path.
		msgDB.Close()
		return nil
	}

	if token != "" {
		reporter.SetToken(token)
	}

	// Re-acquire lock and check again — a concurrent call may have won the race.
	var duplicate *messagereport.Reporter
	defer func() {
		if duplicate != nil {
			duplicate.Shutdown()
		}
	}()
	s.nodeCallbackMu.Lock()
	defer s.nodeCallbackMu.Unlock()
	s.messageReportersMu.Lock()
	defer s.messageReportersMu.Unlock()

	if existing, ok := s.messageReporters[workspaceID]; ok {
		// Concurrent creation won — discard our duplicate.
		duplicate = reporter
		if s.controlPlaneCallbacksStopped() {
			existing.PauseNodeCallbacks()
			return existing
		}
		return existing
	}

	if s.controlPlaneCallbacksStopped() {
		reporter.PauseNodeCallbacks()
	}

	s.messageReporters[workspaceID] = reporter
	slog.Info("Message reporter created for workspace",
		"workspaceId", workspaceID,
		"projectId", projectID,
		"chatSessionId", chatSessionID,
	)
	return reporter
}

// shutdownReporter shuts down the message reporter for a workspace (if any),
// performing a final flush before cleanup.
func (s *Server) shutdownReporter(workspaceID string) {
	s.messageReportersMu.Lock()
	r, ok := s.messageReporters[workspaceID]
	if ok {
		delete(s.messageReporters, workspaceID)
	}
	s.messageReportersMu.Unlock()

	if r != nil {
		r.Shutdown()
		r.LogRetainedMessages("workspace reporter shutdown")
		slog.Info("Message reporter shut down", "workspaceId", workspaceID)
	}
}

// shutdownAllReporters shuts down all per-workspace reporters.
func (s *Server) shutdownAllReporters() {
	s.messageReportersMu.Lock()
	reporters := make(map[string]*messagereport.Reporter, len(s.messageReporters))
	for k, v := range s.messageReporters {
		reporters[k] = v
	}
	s.messageReporters = make(map[string]*messagereport.Reporter)
	s.messageReportersMu.Unlock()

	for wsID, r := range reporters {
		r.Shutdown()
		r.LogRetainedMessages("workspace reporter shutdown")
		slog.Info("Message reporter shut down", "workspaceId", wsID)
	}
}

// setTokenAllReporters refreshes each active reporter with its workspace token.
func (s *Server) setTokenAllReporters() {
	s.messageReportersMu.RLock()
	snapshot := make(map[string]*messagereport.Reporter, len(s.messageReporters))
	for workspaceID, r := range s.messageReporters {
		snapshot[workspaceID] = r
	}
	s.messageReportersMu.RUnlock()

	for workspaceID, r := range snapshot {
		if workspaceToken := s.workspaceCallbackToken(workspaceID); workspaceToken != "" {
			r.SetToken(workspaceToken)
		}
	}
}

// messageReporterDBPath returns the SQLite DB path for a workspace's message
// reporter. Each workspace gets an isolated DB to prevent cross-workspace
// contamination in the outbox. Workspace IDs are sanitized to prevent path
// traversal.
func messageReporterDBPath(basePath, workspaceID string) string {
	// Sanitize: replace path-unsafe characters to prevent directory traversal.
	safe := strings.NewReplacer("/", "_", "..", "_", "\x00", "_").Replace(workspaceID)
	dir := filepath.Dir(basePath)
	return filepath.Join(dir, "messages-"+safe+".db")
}

// messageReporterAdapter bridges acp.MessageReporter (which uses
// acp.MessageReportEntry) to messagereport.Reporter (which uses
// messagereport.Message). This adapter exists to avoid circular imports
// between the acp and messagereport packages.
type messageReporterAdapter struct {
	r             *messagereport.Reporter
	chatSessionID string
	bindingError  error
}

func (a *messageReporterAdapter) Enqueue(entry acp.MessageReportEntry) error {
	if a.bindingError != nil {
		return a.bindingError
	}
	return a.r.EnqueueForSession(messagereport.Message{
		MessageID:    entry.MessageID,
		SessionID:    a.chatSessionID,
		Role:         entry.Role,
		Content:      entry.Content,
		ToolMetadata: entry.ToolMetadata,
		Timestamp:    entry.Timestamp,
		Origin:       entry.Origin,
	}, a.chatSessionID)
}
