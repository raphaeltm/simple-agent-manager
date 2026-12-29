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

// ErrDetachedNamespaceMissing means RootlessKit's detached network namespace file was
// not there: the daemon has not started yet, or RootlessKit runs without
// --detach-netns, which every node SAM creates passes (dockerd-rootless.sh adds it).
var ErrDetachedNamespaceMissing = errors.New("RootlessKit's detached network namespace file is missing")

// errNotDockerUserNamespace means a network namespace was not created by the Docker
// user, for example the VM's own.
var errNotDockerUserNamespace = errors.New("network namespace does not belong to the Docker user")

// NetworkNamespace is RootlessKit's network namespace, where every container of the
// Docker user has its address. The agent's port proxy dials container ports there, and
// the git credential and SAM tools listeners open there.
//
// RootlessKit runs with --detach-netns: its child runs in the VM's own network namespace,
// and the containers' namespace exists only as the file
// <runtime dir>/dockerd-rootless/netns, bind-mounted in the child's mount namespace
// (slirp4netns opens the same file). The child's /proc/<pid>/ns/net is not that
// namespace. It shows only the child's main thread, which is the VM's namespace, or the
// detached one if a goroutine that enters it happened to run on that thread. That
// differs from node to node, so it is never read.
//
// The file sits in a directory the Docker user controls, and the agent reads it as root.
// So its path is looked up once, refusing a link as its last component and any /proc
// link on the way, with every link resolved inside the child's root, and opened for
// reading only after it is shown to be a namespace file (openDetachedNamespace). All the
// checks then run on that descriptor, and the returned target enters through it: it is a namespace file,
// of a network namespace, whose owning user namespace the Docker user created, and it is
// neither the agent's own nor the host's. The child must belong to the Docker user and
// still be the process the pid file named: a pidfd taken before the open must still be
// live after it, so a pid reused in between is refused. The caller closes the target.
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
	f, err := h.openDetachedNamespace(proc)
	if err != nil {
		return netns.Target{}, fmt.Errorf("RootlessKit child %d: %w", pid, err)
	}
	if err := checkNamespaceFile(f, h.uid); err != nil {
		_ = f.Close()
		return netns.Target{}, fmt.Errorf("RootlessKit child %d: %w", pid, err)
	}
	if err := unix.PidfdSendSignal(pidfd, 0, nil, 0); err != nil {
		_ = f.Close()
		return netns.Target{}, fmt.Errorf("RootlessKit child %d exited while its namespace was read: %w", pid, err)
	}
	return netns.FromFile(f)
}

// openDetachedNamespace opens the detached namespace file as the child at proc sees it.
// Links on the way resolve inside the child's root (RootlessKit's --copy-up=/run makes
// /run/user one), a link at the end or a /proc link anywhere is refused, and nothing is
// created.
//
// The Docker user can bind any file over that path, including a device node. Opening a
// device runs its driver's open as root (a terminal would become the agent's controlling
// terminal), so the path is first opened with O_PATH, which runs no driver. Only once
// that descriptor is shown to be a namespace file is the same object opened for reading,
// through the agent's own descriptor link, so no path the Docker user controls is
// looked up twice.
func (h *Host) openDetachedNamespace(proc string) (*os.File, error) {
	root, err := unix.Open(proc+"/root", unix.O_PATH|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, fmt.Errorf("open root directory: %w", err)
	}
	defer unix.Close(root)
	rel := strings.TrimPrefix(filepath.Join(h.RuntimeDir(), "dockerd-rootless", "netns"), "/")
	pathFD, err := unix.Openat2(root, rel, &unix.OpenHow{
		Flags:   unix.O_PATH | unix.O_NOFOLLOW | unix.O_CLOEXEC,
		Resolve: unix.RESOLVE_IN_ROOT | unix.RESOLVE_NO_MAGICLINKS,
	})
	if errors.Is(err, unix.ENOENT) {
		return nil, fmt.Errorf("%w (/%s)", ErrDetachedNamespaceMissing, rel)
	}
	if errors.Is(err, unix.ELOOP) {
		return nil, fmt.Errorf("%w: /%s is reached through a link the agent does not follow", errNotDockerUserNamespace, rel)
	}
	if err != nil {
		return nil, fmt.Errorf("open detached network namespace /%s: %w", rel, err)
	}
	defer unix.Close(pathFD)
	var st unix.Stat_t
	if err := unix.Fstat(pathFD, &st); err != nil {
		return nil, fmt.Errorf("read detached network namespace /%s: %w", rel, err)
	}
	if st.Mode&unix.S_IFMT == unix.S_IFLNK {
		return nil, fmt.Errorf("%w: /%s is a link the agent does not follow", errNotDockerUserNamespace, rel)
	}
	if err := requireNamespaceFS(pathFD); err != nil {
		return nil, err
	}
	fd, err := unix.Open("/proc/thread-self/fd/"+strconv.Itoa(pathFD), unix.O_RDONLY|unix.O_NOCTTY|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, fmt.Errorf("open detached network namespace /%s: %w", rel, err)
	}
	var reopened unix.Stat_t
	if err := unix.Fstat(fd, &reopened); err != nil || reopened.Dev != st.Dev || reopened.Ino != st.Ino {
		unix.Close(fd)
		return nil, fmt.Errorf("%w: /%s changed while it was opened", errNotDockerUserNamespace, rel)
	}
	return os.NewFile(uintptr(fd), "/"+rel), nil
}

// requireNamespaceFS refuses fd unless it is a file of the kernel's namespace file
// system (nsfs).
func requireNamespaceFS(fd int) error {
	var fs unix.Statfs_t
	if err := unix.Fstatfs(fd, &fs); err != nil {
		return fmt.Errorf("read namespace file: %w", err)
	}
	if fs.Type != unix.NSFS_MAGIC {
		return fmt.Errorf("%w: it is not a namespace file", errNotDockerUserNamespace)
	}
	return nil
}

// checkNamespaceFile refuses f unless it is a network namespace whose owning user
// namespace uid created, and is neither the agent's own namespace nor the host's
// (init's). Every check reads f, never a path to it.
func checkNamespaceFile(f *os.File, uid int) error {
	fd := int(f.Fd())
	if err := requireNamespaceFS(fd); err != nil {
		return err
	}
	kind, err := unix.IoctlRetInt(fd, unix.NS_GET_NSTYPE)
	if err != nil {
		return fmt.Errorf("read namespace type: %w", err)
	}
	if kind != unix.CLONE_NEWNET {
		return fmt.Errorf("%w: it is not a network namespace", errNotDockerUserNamespace)
	}
	var st unix.Stat_t
	if err := unix.Fstat(fd, &st); err != nil {
		return fmt.Errorf("read network namespace: %w", err)
	}
	for _, other := range []struct{ path, name string }{
		// The calling thread's namespace, not /proc/self's: that shows the main
		// thread, which a dial into the detached namespace can be holding right now.
		{"/proc/thread-self/ns/net", "the agent's own"},
		{"/proc/1/ns/net", "the host's"},
	} {
		var ost unix.Stat_t
		if err := unix.Stat(other.path, &ost); err != nil {
			return fmt.Errorf("read %s network namespace: %w", other.name, err)
		}
		if ost.Dev == st.Dev && ost.Ino == st.Ino {
			return fmt.Errorf("%w: it is %s", errNotDockerUserNamespace, other.name)
		}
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
