package childenv

import (
	"fmt"

	"golang.org/x/sys/unix"
)

// PerUserProcessCeiling is the most processes one user may run on this Mac: kern.maxprocperuid, or
// this process's own hard limit where that is lower. Zero when neither can be read.
func PerUserProcessCeiling() uint64 {
	var ceiling uint64
	if perUser, err := unix.SysctlUint32("kern.maxprocperuid"); err == nil && perUser > 0 {
		ceiling = uint64(perUser)
	}
	var own unix.Rlimit
	if err := unix.Getrlimit(unix.RLIMIT_NPROC, &own); err == nil && own.Max > 0 && (ceiling == 0 || own.Max < ceiling) {
		ceiling = own.Max
	}
	return ceiling
}

// LimitChatProcesses sets the soft and hard limit on how many processes this process's user may run
// (RLIMIT_NPROC) to the chat's limit, resolved from raw (ResolveChatProcessLimit). On a person's own
// Mac a chat's agent runs as the chat's account and calls it before it starts anything: everything the
// chat starts inherits the limit and cannot raise it. macOS counts every process of the account, also
// those it starts through launchd for the account (a simulator's), but only processes that hold the
// limit are refused a new one.
// It returns the limit set and a note when raw was not used as given. An error means the limit is
// not in place, and the agent then does not start: a chat must never run without one by accident.
func LimitChatProcesses(raw string) (uint64, string, error) {
	limit, note := ResolveChatProcessLimit(ChatProcessLimitEnv, raw, PerUserProcessCeiling())
	want := unix.Rlimit{Cur: limit, Max: limit}
	if err := unix.Setrlimit(unix.RLIMIT_NPROC, &want); err != nil {
		return 0, note, fmt.Errorf("its process limit cannot be set to %d: %w", limit, err)
	}
	var now unix.Rlimit
	if err := unix.Getrlimit(unix.RLIMIT_NPROC, &now); err != nil || now.Cur != limit || now.Max != limit {
		return 0, note, fmt.Errorf("its process limit is %d/%d, not %d (%v)", now.Cur, now.Max, limit, err)
	}
	return limit, note, nil
}
