//go:build !darwin

package childenv

// PerUserProcessCeiling is zero outside macOS: nothing here limits a chat's processes this way.
func PerUserProcessCeiling() uint64 { return 0 }

// LimitChatProcesses does nothing outside macOS and returns zero. A chat on an own Linux machine runs
// in a container, whose process limit stays as it is (internal/machine/container.go,
// slotProcessLimit), and Instant runs one chat per container.
func LimitChatProcesses(string) (uint64, string, error) { return 0, "", nil }
