package server

import (
	"log/slog"
	"path/filepath"

	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/statefiles"
)

// secureStateFolder makes what earlier runs left in the agent's state folder readable by its
// owner only, before the state store opens: nodes created before agents kept these files private
// still have them at the modes SQLite chose. Every agent mode opens the state store, so every
// mode runs this; databases opened earlier (the deployment-mode boot error reporter) are created
// private by statefiles.PrepareSQLite. It only ever removes permissions. A file it cannot change
// is logged and the agent starts anyway, since an agent that does not start cannot report the
// problem; the logged modes show what the node has (no contents are read).
func secureStateFolder(cfg *config.Config) {
	dir := filepath.Dir(cfg.PersistenceDBPath)
	if err := statefiles.Secure(dir, cfg.ResourceHistorySpoolDir, cfg.ErrorReportSpoolDir); err != nil {
		slog.Error("Could not make every agent state file private", "dir", dir, "error", err)
	}
	slog.Info("Agent state file modes", "modes", statefiles.Modes(dir))
}
