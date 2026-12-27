//go:build !linux

package childenv

// HardenProcess is a no-op outside Linux: there is no /proc to protect, and the
// VM agent only runs on Linux in production.
func HardenProcess() error { return nil }

// Dumpable reports true outside Linux, where the flag does not exist.
func Dumpable() (bool, error) { return true, nil }
