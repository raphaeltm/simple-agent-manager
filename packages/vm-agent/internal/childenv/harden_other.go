//go:build !linux

package childenv

// HardenProcess is a no-op outside Linux. The agent also runs on a person's own
// Mac (own-machine mode), so this start-up protection is Linux-only today; the
// Mac equivalent is tracked in
// tasks/backlog/2026-12-27-own-machine-mac-agent-start-up-protection.md.
func HardenProcess() error { return nil }

// Dumpable reports true outside Linux, where the flag does not exist.
func Dumpable() (bool, error) { return true, nil }
