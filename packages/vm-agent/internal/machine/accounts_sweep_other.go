//go:build !darwin

package machine

import (
	"runtime"
	"time"

	"golang.org/x/sys/unix"
)

func unlockFile(int, *unix.Stat_t) error { return nil }

func unlockEntry(int, string, *unix.Stat_t) error { return nil }

func unlockFolder(int) (func(), error) { return nil, unix.EPERM }

// throttleThisThread only locks the goroutine to its thread, as on a Mac.
func throttleThisThread() error {
	runtime.LockOSThread()
	return nil
}

// chatStartedAt is when the slot's link last changed here, where files have no birth time.
func chatStartedAt(slotDir string) time.Time {
	var st unix.Stat_t
	if err := unix.Lstat(slotDir, &st); err != nil {
		return time.Now()
	}
	return time.Unix(st.Ctim.Unix())
}
