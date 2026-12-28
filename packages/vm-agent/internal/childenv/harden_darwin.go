//go:build darwin

package childenv

import "golang.org/x/sys/unix"

// HardenProcess refuses debuggers for the VM agent process on a person's Mac
// (PT_DENY_ATTACH). It covers ptrace attach only: whether another process of the
// same user can read the agent's memory through its task port is macOS policy,
// which TestAccountsOnARealMac measures (vmmap, sample, heap as the chat's user).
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
