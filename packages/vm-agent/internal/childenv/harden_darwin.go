//go:build darwin

package childenv

import "golang.org/x/sys/unix"

// HardenProcess refuses debuggers for the VM agent process on a person's Mac
// (PT_DENY_ATTACH). It covers ptrace attach only: task_for_pid never looks at it.
// The agent's memory is kept from other processes of the same user by the
// hardened runtime the machine's service signs the agent with
// (signAgentWithHardenedRuntime in internal/machine), which TestAccountsOnARealMac
// measures.
// The agent's start-up environment holds no credential there: the launcher hands
// the slot secret over on a pipe (CALLBACK_TOKEN_FD), which the agent reads once
// and closes. See accountLauncher.Start in internal/machine.
//
// A process that is already being traced exits when it makes this call, so an
// agent started under a debugger (dlv) on a Mac ends at once. macOS has no way to
// read the flag back, so Dumpable cannot confirm it.
func HardenProcess() error { return unix.PtraceDenyAttach() }

// Dumpable reports true on macOS, which has no dumpable flag.
func Dumpable() (bool, error) { return true, nil }
