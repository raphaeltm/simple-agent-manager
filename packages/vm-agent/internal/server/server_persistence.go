package server

import (
	"fmt"
	"log/slog"
	"os"
	"path/filepath"

	"github.com/workspace/vm-agent/internal/acp"
	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/errorreport"
	"github.com/workspace/vm-agent/internal/messagereport"
	"github.com/workspace/vm-agent/internal/persistence"
)

func openServerPersistence(cfg *config.Config, errorReporter *errorreport.Reporter) (*persistence.Store, error) {
	// Open persistence store for cross-device session state.
	// Ensure the parent directory exists.
	if err := os.MkdirAll(filepath.Dir(cfg.PersistenceDBPath), 0o700); err != nil {
		return nil, fmt.Errorf("create persistence directory: %w", err)
	}
	secureStateFolder(cfg)
	store, err := persistence.Open(cfg.PersistenceDBPath)
	if err != nil {
		return nil, fmt.Errorf("open persistence store: %w", err)
	}
	if err := os.Chmod(cfg.PersistenceDBPath, 0o600); err != nil {
		return nil, fmt.Errorf("restrict persistence store permissions: %w", err)
	}
	if cfg.CallbackToken != "" {
		var keyErr error
		if cfg.CallbackTokenFile != "" && !cfg.IsStandaloneMode() {
			keyErr = store.PinCallbackTokenEncryptionSecret(cfg.CallbackToken, cfg.PersistenceDBPath+".callback-key")
		} else {
			keyErr = store.SetCallbackTokenEncryptionSecret(cfg.CallbackToken)
		}
		if keyErr != nil {
			// Keep independently authenticated management and node callbacks alive.
			// Ciphertext stays untouched; scoped reissue is tracked in idea 01MAV1136B9PJ78QZBENK857EP.
			store.MarkCallbackEncryptionUnavailable()
			slog.Error("Workspace credential persistence is degraded; restore the paired key or replace the node")
			errorReporter.Report(errorreport.ErrorEntry{Source: "persistence.callback_key_unavailable", Level: "error", Message: "Stored workspace credentials are unavailable. Restore the paired key from backup, or recover the exact key from the original first-boot callback credential and verify its saved fingerprint. If neither is available, recreate the affected workspaces or replace the node. Node management and reporting remain available."})
		}
	}
	if err := store.MarkActiveJobsInterrupted(); err != nil {
		return nil, fmt.Errorf("mark interrupted vm jobs: %w", err)
	}

	return store, nil
}

func newBootMessageReporters(cfg *config.Config, gatewayConfig *acp.GatewayConfig) map[string]*messagereport.Reporter {
	// Per-workspace message reporters for chat message persistence.
	// Each workspace gets its own reporter instance with isolated outbox DB,
	// preventing cross-workspace message contamination on multi-workspace nodes.
	messageReporters := make(map[string]*messagereport.Reporter)
	if wsID, ok := bootMessageReporterWorkspaceID(cfg); ok {
		dbPath := messageReporterDBPath(cfg.PersistenceDBPath, wsID)
		msgDB, dbErr := openSQLiteDB(dbPath)
		if dbErr != nil {
			slog.Warn("Failed to open message reporter DB; chat persistence disabled", "error", dbErr)
		} else {
			msgReporterCfg := messagereport.LoadConfigFromEnv()
			msgReporterCfg.ProjectID = cfg.ProjectID
			msgReporterCfg.SessionID = cfg.ChatSessionID
			msgReporterCfg.WorkspaceID = wsID
			msgReporterCfg.Endpoint = cfg.ControlPlaneURL
			r, rErr := messagereport.New(msgDB, msgReporterCfg)
			if rErr != nil {
				slog.Warn("Failed to create message reporter; chat persistence disabled", "error", rErr)
				msgDB.Close()
			} else {
				messageReporters[wsID] = r
				// Set on acpConfig for the boot-time workspace (single-workspace path).
				gatewayConfig.MessageReporter = &messageReporterAdapter{r: r, chatSessionID: cfg.ChatSessionID}
				slog.Info("Message reporter enabled", "workspaceId", wsID, "projectId", cfg.ProjectID, "sessionId", cfg.ChatSessionID)
			}
		}
	} else if cfg.ProjectID != "" && cfg.ChatSessionID != "" {
		slog.Warn("Message reporter disabled until workspace context is available",
			"projectId", cfg.ProjectID,
			"sessionId", cfg.ChatSessionID,
			"nodeId", cfg.NodeID,
			"reason", "missing_workspace_id",
		)
	}

	return messageReporters
}
