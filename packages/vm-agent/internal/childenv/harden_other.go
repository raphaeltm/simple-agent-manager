//go:build !linux && !darwin

package childenv

// HardenProcess is a no-op outside Linux and macOS.
func HardenProcess() error { return nil }

// Dumpable reports true outside Linux, where the flag does not exist.
func Dumpable() (bool, error) { return true, nil }

// HardeningRequired: elsewhere a failed check is logged and the agent starts.
const HardeningRequired = false
