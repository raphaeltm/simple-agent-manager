//go:build darwin

package childenv

import "golang.org/x/sys/unix"

// HardenProcess refuses debuggers for the VM agent process on a person's Mac
// (PT_DENY_ATTACH), so another process of the same user cannot attach to the agent
// and read the credentials it holds in memory. The agent's start-up environment
// holds no credential there: the launcher hands the slot secret over on a pipe
// (CALLBACK_TOKEN_FD), which the agent reads once and closes. See
// accountLauncher.Start in internal/machine.
//
// macOS has no way to read the flag back, so Dumpable cannot confirm it.
func HardenProcess() error { return unix.PtraceDenyAttach() }

// Dumpable reports true on macOS, which has no dumpable flag.
func Dumpable() (bool, error) { return true, nil }
