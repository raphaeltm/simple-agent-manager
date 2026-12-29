//go:build darwin

package machine

import (
	"runtime"

	"golang.org/x/sys/unix"
)

// userLocks are the flags a user can set to keep a file or folder from changes, which root can clear.
const userLocks = unix.UF_IMMUTABLE | unix.UF_APPEND

// keptBySystem says whether macOS keeps an entry from being removed, root included: the system flag no
// user can set (SF_NOUNLINK), as on the folders it makes for each user in /private/var/folders. Tests
// replace it.
var keptBySystem = func(st *unix.Stat_t) bool { return st.Flags&unix.SF_NOUNLINK != 0 }

// unlockFile clears what the file's user set to keep it from changes; it is about to go.
func unlockFile(fd int, st *unix.Stat_t) error {
	if st.Flags&userLocks == 0 {
		return nil
	}
	return unix.Fchflags(fd, int(st.Flags&^userLocks))
}

// unlockEntry clears the locks a user set on an entry of a folder, a link itself included, after
// checking it is the entry that was looked at.
func unlockEntry(parent int, name string, st *unix.Stat_t) error {
	if st.Flags&userLocks == 0 {
		return nil
	}
	fd, err := unix.Openat(parent, name, unix.O_RDONLY|unix.O_SYMLINK|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if err != nil {
		return err
	}
	defer unix.Close(fd)
	var now unix.Stat_t
	if err := unix.Fstat(fd, &now); err != nil {
		return err
	}
	if keyOf(&now) != keyOf(st) {
		return unix.ENOENT // swapped since it was looked at
	}
	return unix.Fchflags(fd, int(now.Flags&^userLocks))
}

// unlockFolder clears the locks of a folder so that a name in it can go, and returns how to set them
// again.
func unlockFolder(fd int) (func(), error) {
	var st unix.Stat_t
	if err := unix.Fstat(fd, &st); err != nil {
		return nil, err
	}
	if st.Flags&userLocks == 0 {
		return nil, unix.EPERM
	}
	if err := unix.Fchflags(fd, int(st.Flags&^userLocks)); err != nil {
		return nil, err
	}
	return func() { _ = unix.Fchflags(fd, int(st.Flags)) }, nil
}

// throttleThisThread puts the calling thread in the background, as Spotlight and Time Machine run:
// its disk reads and writes come behind everything else the Mac does, and so does its processor time
// (setpriority(2), PRIO_DARWIN_THREAD). It locks the goroutine to its thread and never unlocks it, so
// the thread ends with the goroutine and nothing else runs on it.
func throttleThisThread() error {
	runtime.LockOSThread()
	return unix.Setpriority(unix.PRIO_DARWIN_THREAD, 0, unix.PRIO_DARWIN_BG)
}

// threadInBackground says whether the calling thread is in the background, for the test on a Mac.
func threadInBackground() (bool, error) {
	prio, err := unix.Getpriority(unix.PRIO_DARWIN_THREAD, 0)
	return prio != 0, err
}

// kauthNone is KAUTH_UID_NONE and KAUTH_GID_NONE: leave the owner and group as they are.
const kauthNone = ^uint32(0) - 100

// dropACL removes the access control list of the file open at fd, through the descriptor, so that no
// link swapped in on the way can send it elsewhere. It is fchmod_extended(2) with _FILESEC_REMOVE_ACL
// ((void *)1), the owner, group and mode (-1) left as they are: what chmod -N does by name. Tests
// replace it.
var dropACL = func(fd int) error {
	_, _, errno := unix.Syscall6(unix.SYS_FCHMOD_EXTENDED, uintptr(fd), uintptr(kauthNone), uintptr(kauthNone), uintptr(^uint32(0)), 1, 0)
	if errno != 0 {
		return errno
	}
	return nil
}
