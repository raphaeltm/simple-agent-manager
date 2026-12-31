package chatengine

import (
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"os"
	"os/exec"
	"runtime"
	"syscall"

	"github.com/workspace/vm-agent/internal/childenv"
)

// usualSocket is where programs expect Docker, and the path they name when they hand Docker to a
// container of theirs. Docker looks for that path here.
const usualSocket = "/run/docker.sock"

// Enter runs a program under another SELinux context. systemd may not start RootlessKit in the
// confined context itself: its policy lets it run no file of a container.
func Enter(args []string) error {
	if len(args) < 2 {
		return errors.New("usage: " + EnterCommand + " <context> <program> [arguments]")
	}
	runtime.LockOSThread()
	if err := os.WriteFile("/proc/thread-self/attr/exec", []byte(args[0]), 0); err != nil {
		return fmt.Errorf("SELinux refused the context %s: %w", args[0], err)
	}
	return fmt.Errorf("start %s: %w", args[1], syscall.Exec(args[1], args[1:], childenv.Environ()))
}

// Daemon runs as the first program in the chat's namespaces, whose root it is, and becomes the chat's
// Docker daemon. args are the daemon's: the program, --host unix://<socket> first, and the rest.
func Daemon(socket string, args []string) error {
	if len(args) == 0 {
		return errors.New("usage: " + DaemonCommand + " <socket> <daemon> [arguments]")
	}
	// With these, Docker insists on its rootless mode, which ignores the limits of containers.
	for _, name := range []string{"ROOTLESSKIT_STATE_DIR", "ROOTLESSKIT_PARENT_EUID", "ROOTLESSKIT_PARENT_EGID"} {
		if err := os.Unsetenv(name); err != nil {
			return err
		}
	}
	if err := os.Remove(usualSocket); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	if err := os.Symlink(socket, usualSocket); err != nil {
		return err
	}
	// Containers reach the network through this namespace. It is the chat's own, not the machine's.
	if err := os.WriteFile("/proc/sys/net/ipv4/ip_forward", []byte("1"), 0); err != nil {
		return fmt.Errorf("let containers reach the network: %w", err)
	}
	if err := os.WriteFile("/proc/sys/net/ipv6/conf/all/forwarding", []byte("1"), 0); err != nil {
		slog.Warn("containers of this chat have no IPv6", "error", err)
	}
	program, err := exec.LookPath(args[0])
	if err != nil {
		return err
	}
	return fmt.Errorf("start %s: %w", program, syscall.Exec(program, args, childenv.Environ()))
}

// endsWithParent keeps Docker's proxy from holding a port that its container no longer has.
func endsWithParent() *syscall.SysProcAttr {
	return &syscall.SysProcAttr{Pdeathsig: syscall.SIGKILL}
}
