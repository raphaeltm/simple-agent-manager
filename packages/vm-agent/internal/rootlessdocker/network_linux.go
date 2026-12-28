//go:build linux

package rootlessdocker

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"golang.org/x/sys/unix"

	"github.com/workspace/vm-agent/internal/netns"
)

// maxChildPIDFileSize bounds the read of RootlessKit's pid file: a process id is a few
// digits, and the file lives in a directory the Docker user controls.
const maxChildPIDFileSize = 32

// ChildPID is a process inside RootlessKit's network namespace, where the daemon's
// bridge and every container address live. The VM's own namespace cannot reach them.
//
// The pid file is in the Docker user's runtime directory, which that user can change,
// and the agent reads it as root. So it is opened without following a link, must be a
// regular file the Docker user owns, is read only up to a few bytes, and its content
// is never repeated in an error (an error reaches logs and proxy responses).
func (h *Host) ChildPID() (int, error) {
	path := filepath.Join(h.RuntimeDir(), "dockerd-rootless", "child_pid")
	fd, err := unix.Open(path, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if err != nil {
		return 0, fmt.Errorf("open RootlessKit child pid file: %w", err)
	}
	f := os.NewFile(uintptr(fd), path)
	defer f.Close()
	var st unix.Stat_t
	if err := unix.Fstat(fd, &st); err != nil {
		return 0, fmt.Errorf("read RootlessKit child pid file: %w", err)
	}
	if st.Mode&unix.S_IFMT != unix.S_IFREG {
		return 0, errors.New("RootlessKit child pid file is not a regular file")
	}
	if int(st.Uid) != h.uid {
		return 0, fmt.Errorf("RootlessKit child pid file belongs to uid %d, not the Docker user %d", st.Uid, h.uid)
	}
	raw, err := io.ReadAll(io.LimitReader(f, maxChildPIDFileSize+1))
	if err != nil {
		return 0, fmt.Errorf("read RootlessKit child pid file: %w", err)
	}
	if len(raw) > maxChildPIDFileSize {
		return 0, errors.New("RootlessKit child pid file is too large to hold a process id")
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(raw)))
	if err != nil || pid <= 1 {
		return 0, errors.New("RootlessKit child pid file does not hold a process id")
	}
	return pid, nil
}

// NetworkNamespace is RootlessKit's network namespace, where every container of the
// Docker user has its address. The agent's port proxy dials container ports there.
//
// The pid comes from a file the Docker user controls, so the namespace is accepted
// only if it is one the Docker user created: its owning user namespace must belong to
// the Docker user, which the VM's own namespace (owned by root's) never does. The
// process must also belong to the Docker user and still be the process the pid file
// named: a pidfd taken before the checks must still be live after them, so a pid
// reused in between is refused rather than trusted.
func (h *Host) NetworkNamespace() (netns.Target, error) {
	pid, err := h.ChildPID()
	if err != nil {
		return netns.Target{}, err
	}
	pidfd, err := unix.PidfdOpen(pid, 0)
	if err != nil {
		return netns.Target{}, fmt.Errorf("RootlessKit child %d is not running: %w", pid, err)
	}
	defer unix.Close(pidfd)

	proc := "/proc/" + strconv.Itoa(pid)
	var st unix.Stat_t
	if err := unix.Stat(proc, &st); err != nil {
		return netns.Target{}, fmt.Errorf("read RootlessKit child %d: %w", pid, err)
	}
	if int(st.Uid) != h.uid {
		return netns.Target{}, fmt.Errorf("RootlessKit child %d belongs to uid %d, not the Docker user %d", pid, st.Uid, h.uid)
	}
	target, err := netns.Identify(proc + "/ns/net")
	if err != nil {
		return netns.Target{}, err
	}
	if err := checkNamespaceOwner(target, h.uid); err != nil {
		return netns.Target{}, fmt.Errorf("RootlessKit child %d: %w", pid, err)
	}
	if err := unix.PidfdSendSignal(pidfd, 0, nil, 0); err != nil {
		return netns.Target{}, fmt.Errorf("RootlessKit child %d exited while its namespace was read: %w", pid, err)
	}
	return target, nil
}

// errNotDockerUserNamespace means a network namespace was not created by the Docker
// user, for example the VM's own.
var errNotDockerUserNamespace = errors.New("network namespace does not belong to the Docker user")

// checkNamespaceOwner refuses target unless it is still the namespace that was
// identified, is not the agent's own, and its owning user namespace was created by uid.
func checkNamespaceOwner(target netns.Target, uid int) error {
	self, err := netns.Identify("/proc/self/ns/net")
	if err != nil {
		return err
	}
	if self.ID == target.ID {
		return fmt.Errorf("%w: it is the agent's own", errNotDockerUserNamespace)
	}
	fd, err := unix.Open(target.Path, unix.O_RDONLY|unix.O_CLOEXEC, 0)
	if err != nil {
		return fmt.Errorf("open network namespace: %w", err)
	}
	defer unix.Close(fd)
	var st unix.Stat_t
	if err := unix.Fstat(fd, &st); err != nil {
		return fmt.Errorf("read network namespace: %w", err)
	}
	if got := fmt.Sprintf("%d:%d", st.Dev, st.Ino); got != target.ID {
		return fmt.Errorf("%w: resolved %s, found %s", netns.ErrNamespaceChanged, target.ID, got)
	}
	userns, err := unix.IoctlRetInt(fd, unix.NS_GET_USERNS)
	if err != nil {
		return fmt.Errorf("read owning user namespace: %w", err)
	}
	defer unix.Close(userns)
	owner, err := unix.IoctlGetUint32(userns, unix.NS_GET_OWNER_UID)
	if err != nil {
		return fmt.Errorf("read user namespace owner: %w", err)
	}
	if int(owner) != uid {
		return fmt.Errorf("%w: its user namespace was created by uid %d, not %d", errNotDockerUserNamespace, owner, uid)
	}
	return nil
}
