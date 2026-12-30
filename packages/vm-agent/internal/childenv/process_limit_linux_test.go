package childenv

import (
	"testing"

	"golang.org/x/sys/unix"
)

// On Linux the helper does nothing: a chat there runs in a container with its own process limit.
func TestLimitChatProcessesLeavesLinuxAlone(t *testing.T) {
	var before, after unix.Rlimit
	if err := unix.Getrlimit(unix.RLIMIT_NPROC, &before); err != nil {
		t.Fatal(err)
	}
	limit, note, err := LimitChatProcesses("300")
	if err != nil || limit != 0 || note != "" {
		t.Fatalf("LimitChatProcesses = %d, %q, %v; want nothing done", limit, note, err)
	}
	if err := unix.Getrlimit(unix.RLIMIT_NPROC, &after); err != nil {
		t.Fatal(err)
	}
	if after != before || PerUserProcessCeiling() != 0 {
		t.Fatalf("limit changed from %+v to %+v, ceiling %d", before, after, PerUserProcessCeiling())
	}
}
