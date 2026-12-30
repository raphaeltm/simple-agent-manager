package childenv

import (
	"errors"
	"fmt"
	"os"
	"unsafe"

	"golang.org/x/sys/unix"
)

const (
	csOpsStatus    = 0       // CS_OPS_STATUS
	csGetTaskAllow = 0x4     // CS_GET_TASK_ALLOW
	csRuntime      = 0x10000 // CS_RUNTIME
)

// errDebuggable: this process runs without the hardened runtime, or with leave to be debugged.
var errDebuggable = errors.New("the agent process runs without the hardened runtime")

// HardenProcess checks that the kernel runs this process with the hardened runtime and without
// leave to be debugged, and sets its core file limit to zero. On a person's own Mac a chat's coding agent runs as this process's user;
// SAM's service signs the program so (internal/machine/hardened.go), and this is the check that it
// took. It returns an error otherwise, and the agent then does not start
// (main.protectControlPlaneCredentials).
func HardenProcess() error {
	var status uint32
	if _, _, errno := unix.Syscall6(unix.SYS_CSOPS, uintptr(os.Getpid()), csOpsStatus,
		uintptr(unsafe.Pointer(&status)), unsafe.Sizeof(status), 0, 0); errno != 0 {
		return fmt.Errorf("%w: its code signing status cannot be read: %w", errDebuggable, errno)
	}
	if status&csRuntime == 0 || status&csGetTaskAllow != 0 {
		return fmt.Errorf("%w: code signing status %#x", errDebuggable, status)
	}
	// A crash must not write the agent's memory to a core file its user can read.
	none := unix.Rlimit{Cur: 0, Max: 0}
	if err := unix.Setrlimit(unix.RLIMIT_CORE, &none); err != nil {
		return fmt.Errorf("%w: its core file limit cannot be set to zero: %w", errDebuggable, err)
	}
	var now unix.Rlimit
	if err := unix.Getrlimit(unix.RLIMIT_CORE, &now); err != nil || now.Cur != 0 || now.Max != 0 {
		return fmt.Errorf("%w: its core file limit is not zero (%d/%d, %v)", errDebuggable, now.Cur, now.Max, err)
	}
	return nil
}

// Dumpable reports true on a Mac, where the flag does not exist.
func Dumpable() (bool, error) { return true, nil }

// HardeningRequired: on a Mac the agent does not start without the hardened runtime. Unlike
// Linux's flag, it is set when the program is signed, so a failed check is a mistake to stop on.
const HardeningRequired = true
