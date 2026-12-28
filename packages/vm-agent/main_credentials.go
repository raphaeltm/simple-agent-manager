package main

import (
	"fmt"
	"log/slog"
	"os"

	"github.com/workspace/vm-agent/internal/childenv"
	"github.com/workspace/vm-agent/internal/config"
)

// loadAgentConfig is the only way main gets its configuration: it loads and validates it, then
// protects the control-plane credentials it now holds, so that no start-up path can skip the step.
func loadAgentConfig() (*config.Config, error) {
	// A launcher that hands the credential over on a descriptor (a person's Mac) gets the process
	// hardened before the credential is read, so it is never in memory unprotected.
	if os.Getenv(config.EnvCallbackTokenFD) != "" {
		if err := childenv.HardenProcess(); err != nil {
			slog.Error("Failed to harden the agent process before reading its credential", "error", err)
		}
	}
	cfg, err := config.Load()
	if err != nil {
		return nil, fmt.Errorf("load configuration: %w", err)
	}
	if err := cfg.Validate(); err != nil {
		return nil, fmt.Errorf("validate configuration: %w", err)
	}
	protectControlPlaneCredentials(cfg)
	return cfg, nil
}

// protectControlPlaneCredentials runs once configuration holds the control-plane
// credentials. Nothing this agent starts may inherit them: coding agents,
// workspace commands, git (which runs repository hooks) and compose (which
// interpolates the user's file). Children started with a nil environment
// inherit this process's, so it is cleared here.
//
// In standalone mode (Instant, a person's machine) the coding agent runs as
// this process's user, so the process is also hardened (childenv.HardenProcess).
// On Linux it is marked non-dumpable: that keeps the start-up environment the
// kernel recorded, and this process's memory, from other processes of the same
// user. On macOS it refuses debuggers; there the credential is not in the
// start-up environment at all (CALLBACK_TOKEN_FD), and hardening it again here
// is harmless. A failure is logged at error level and start-up continues:
// children still inherit no credential, but on Linux the agent's own
// /proc/<pid>/environ then stays readable to processes of its user. Refusing to
// start would take every Instant chat down on a kernel that rejects the call.
func protectControlPlaneCredentials(cfg *config.Config) {
	childenv.ClearProcessEnv()
	if !cfg.IsStandaloneMode() {
		return
	}
	if err := childenv.HardenProcess(); err != nil {
		slog.Error("Failed to harden the agent process", "error", err)
	}
}
