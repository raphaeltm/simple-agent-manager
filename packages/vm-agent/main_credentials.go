package main

import (
	"errors"
	"fmt"
	"log/slog"

	"github.com/workspace/vm-agent/internal/childenv"
	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/machine"
)

// Tests replace these to reach a kernel that refuses, and a chat with user ids of its own.
var (
	hardenProcess   = childenv.HardenProcess
	runsWithChatIDs = machine.RunsWithChatIDs
)

// loadAgentConfig is the only way main gets its configuration: it loads and validates it, then
// protects the control-plane credentials it now holds, so that no start-up path can skip the step.
func loadAgentConfig() (*config.Config, error) {
	cfg, err := config.Load()
	if err != nil {
		return nil, fmt.Errorf("load configuration: %w", err)
	}
	if err := cfg.Validate(); err != nil {
		return nil, fmt.Errorf("validate configuration: %w", err)
	}
	if err := protectControlPlaneCredentials(cfg); err != nil {
		return nil, err
	}
	return cfg, nil
}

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
// A chat with user ids of its own on a person's Linux machine does refuse.
//
// On a person's own Mac the chat's process limit is set first (limitChatProcesses).
//
// On a person's own Mac the protection is the hardened runtime the program is
// signed with (internal/machine/hardened.go), and a process without it does not
// start: the error says why, and the agent's log records it
// (childenv.HardeningRequired).
func protectControlPlaneCredentials(cfg *config.Config) error {
	childenv.ClearProcessEnv()
	if !cfg.IsStandaloneMode() {
		return nil
	}
	if err := limitChatProcesses(cfg.ChatProcessLimit); err != nil {
		return err
	}
	if err := hardenProcess(); err != nil {
		if childenv.HardeningRequired || runsWithChatIDs() {
			return fmt.Errorf("refusing to start: %w", err)
		}
		slog.Error("Failed to mark the agent process non-dumpable", "error", err)
	} else if childenv.HardeningRequired {
		slog.Info("Agent process runs with the hardened runtime and writes no core file")
	}
	return nil
}

// errChatProcessLimit names the refusal of a chat whose process limit could not be set. The agent logs
// it as its reason not to start, which the machine service records as the chat's start error and in
// its log (machine.agentRefusal). After the clamp, lowering a limit cannot fail short of a change in
// macOS, but then every chat on the Mac would refuse to start with this reason.
var errChatProcessLimit = errors.New("the chat's process limit is not in place")

// limitProcesses is childenv.LimitChatProcesses; a test replaces it to reach the refusal.
var limitProcesses = childenv.LimitChatProcesses

// limitChatProcesses caps how many processes a chat on a person's own Mac may run, before the agent
// starts anything (childenv.LimitChatProcesses); elsewhere it does nothing. It logs the limit applied,
// and a note when the setting was not used as given. A limit that cannot be set stops the start: a
// chat must not run without one by accident.
func limitChatProcesses(raw string) error {
	limit, note, err := limitProcesses(raw)
	if note != "" {
		slog.Warn("Chat process limit setting not used as given", "note", note)
	}
	if err != nil {
		return fmt.Errorf("refusing to start: %w: %w", errChatProcessLimit, err)
	}
	if limit > 0 {
		slog.Info("Chat process limit applied", "limit", limit)
	}
	return nil
}
