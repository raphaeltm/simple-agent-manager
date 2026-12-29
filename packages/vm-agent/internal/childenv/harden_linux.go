//go:build linux

package childenv

import "syscall"

const (
	prGetDumpable = 3 // PR_GET_DUMPABLE, linux/prctl.h
	prSetDumpable = 4 // PR_SET_DUMPABLE, linux/prctl.h
)

// HardenProcess marks the VM agent process as not dumpable. The kernel then
// refuses other processes of the same user, which have no CAP_SYS_PTRACE, access
// to the agent's /proc/<pid>/environ, /proc/<pid>/mem and ptrace. Without it, a
// coding agent running as the VM agent's user could read the credentials the VM
// agent was started with from the environment block the kernel recorded at exec
// time, which ClearProcessEnv cannot rewrite.
//
// A child process gets the normal dumpable state back when it execs, so the
// processes the VM agent starts stay debuggable. It returns an error when the
// kernel refused the change or did not apply it.
func HardenProcess() error {
	if _, _, errno := syscall.RawSyscall(syscall.SYS_PRCTL, prSetDumpable, 0, 0); errno != 0 {
		return errno
	}
	dumpable, err := Dumpable()
	if err != nil {
		return err
	}
	if dumpable {
		return errNotApplied
	}
	return nil
}

// Dumpable reports the process's dumpable flag.
func Dumpable() (bool, error) {
	value, _, errno := syscall.RawSyscall(syscall.SYS_PRCTL, prGetDumpable, 0, 0)
	if errno != 0 {
		return false, errno
	}
	return value != 0, nil
}

// HardeningRequired: a kernel that refuses the flag must not take every Instant chat down, so a
// failed check is logged and the agent starts (main.protectControlPlaneCredentials).
const HardeningRequired = false
