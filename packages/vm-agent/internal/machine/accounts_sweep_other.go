//go:build !darwin

package machine

import (
	"runtime"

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

// dropACL has nothing to do where the walk does not run in production (it runs on macOS); tests on
// other systems give their folders no access control list. Tests replace it.
var dropACL = func(int) error { return nil }

// keptBySystem: only macOS keeps folders from root by a flag. Tests replace it.
var keptBySystem = func(*unix.Stat_t) bool { return false }
