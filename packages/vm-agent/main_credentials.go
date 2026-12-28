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
	if err := hardenBeforeCredentialHandOver(); err != nil {
		return nil, err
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

// hardenProcess is childenv.HardenProcess; tests replace it to make it fail.
var hardenProcess = childenv.HardenProcess

// hardenBeforeCredentialHandOver hardens the process before a launcher's descriptor is read (a
// person's Mac, CALLBACK_TOKEN_FD), so the credential is never in memory unprotected. It fails
// closed: such a launcher's slot is reported to SAM as protected, so an agent that could not
// protect itself must not take the credential. main calls it first, before anything else runs;
// loadAgentConfig calls it again so that no start-up path can skip it (it is idempotent).
func hardenBeforeCredentialHandOver() error {
	if os.Getenv(config.EnvCallbackTokenFD) == "" {
		return nil
	}
	if err := hardenProcess(); err != nil {
		return fmt.Errorf("harden the agent process before reading its credential: %w", err)
	}
	return nil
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
