package main

import (
	"log/slog"

	"github.com/workspace/vm-agent/internal/childenv"
	"github.com/workspace/vm-agent/internal/config"
)

// protectControlPlaneCredentials runs once configuration holds the control-plane
// credentials. Nothing this agent starts may inherit them: coding agents,
// workspace commands, git (which runs repository hooks) and compose (which
// interpolates the user's file). Children started with a nil environment
// inherit this process's, so it is cleared here.
//
// In standalone mode (Instant, a person's machine) the coding agent runs as
// this process's user, so the process is also marked non-dumpable: that keeps
// the start-up environment the kernel recorded, and this process's memory, from
// other processes of the same user. A failure is logged at error level and
// start-up continues: children still inherit no credential, but the agent's own
// /proc/<pid>/environ then stays readable to processes of its user. Refusing to
// start would take every Instant chat down on a kernel that rejects the call.
func protectControlPlaneCredentials(cfg *config.Config) {
	childenv.ClearProcessEnv()
	if !cfg.IsStandaloneMode() {
		return
	}
	if err := childenv.HardenProcess(); err != nil {
		slog.Error("Failed to mark the agent process non-dumpable", "error", err)
	}
}
