//go:build !linux && !darwin

package childenv

// HardenProcess is a no-op on systems the agent does not start chats on.
func HardenProcess() error { return nil }

// Dumpable reports true where the flag does not exist.
func Dumpable() (bool, error) { return true, nil }
