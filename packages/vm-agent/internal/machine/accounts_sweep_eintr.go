package machine

// A call on a folder of a cloud service, such as a File Provider folder of iCloud Drive or Dropbox in
// an owner's home, can be interrupted (EINTR) while the service fetches it. The os package tries such
// a call again; the walk and the list make the calls themselves, so they try again too, a bounded
// number of times, before the folder counts as one they could not look into, which keeps a number
// waiting for the next pass (seen on the test Mac on 2026-12-30, once).

import (
	"errors"

	"golang.org/x/sys/unix"
)

// sweepEINTRTries bounds how often one interrupted call is made. The os package has no bound; one
// here keeps a folder that is interrupted at every try from stalling a pass, which then counts it as
// a folder it could not look into.
const sweepEINTRTries = 16

// walkOpenat, walkFstatat and walkUnlinkat are the calls the walk makes on names; tests interrupt them.
var (
	walkOpenat   = unix.Openat
	walkFstatat  = unix.Fstatat
	walkUnlinkat = unix.Unlinkat
)

func againIfInterrupted(call func() error) error {
	var err error
	for range sweepEINTRTries {
		if err = call(); !errors.Is(err, unix.EINTR) {
			return err
		}
	}
	return err
}

func openatWalk(dir int, name string, flags int, mode uint32) (int, error) {
	fd := -1
	err := againIfInterrupted(func() error {
		var err error
		fd, err = walkOpenat(dir, name, flags, mode)
		return err
	})
	return fd, err
}

func openWalk(path string, flags int, mode uint32) (int, error) {
	return openatWalk(unix.AT_FDCWD, path, flags, mode)
}

func fstatatWalk(dir int, name string, st *unix.Stat_t, flags int) error {
	return againIfInterrupted(func() error { return walkFstatat(dir, name, st, flags) })
}

func unlinkatWalk(dir int, name string, flags int) error {
	return againIfInterrupted(func() error { return walkUnlinkat(dir, name, flags) })
}
