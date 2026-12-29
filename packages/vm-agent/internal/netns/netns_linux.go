//go:build linux

package netns

import (
	"context"
	"fmt"
	"net"
	"os"
	"runtime"
	"time"

	"golang.org/x/sys/unix"
)

// Identify returns the target for the network namespace at path as it is now.
func Identify(path string) (Target, error) {
	var st unix.Stat_t
	if err := unix.Stat(path, &st); err != nil {
		return Target{}, fmt.Errorf("read network namespace %s: %w", path, err)
	}
	return Target{Path: path, ID: identity(st)}, nil
}

func identity(st unix.Stat_t) string { return fmt.Sprintf("%d:%d", st.Dev, st.Ino) }

// FromFile makes a target of a namespace the caller has open, and takes ownership of f:
// the target's Close closes it. Use it when the namespace was found through a path
// someone else controls. The checks run on f, and entering the target uses f, so no
// path is looked up again between them.
func FromFile(f *os.File) (Target, error) {
	var st unix.Stat_t
	if err := unix.Fstat(int(f.Fd()), &st); err != nil {
		_ = f.Close()
		return Target{}, fmt.Errorf("read network namespace: %w", err)
	}
	return Target{ID: identity(st), file: f}, nil
}

// descriptor is what setns enters for target, and the function that releases it.
func (t Target) descriptor() (int, func(), error) {
	if t.file != nil {
		return int(t.file.Fd()), func() { runtime.KeepAlive(t.file) }, nil
	}
	fd, err := OpenVerified(t)
	if err != nil {
		return -1, nil, err
	}
	return fd, func() { _ = unix.Close(fd) }, nil
}

// OpenVerified opens target's namespace and returns the descriptor, or ErrNamespaceChanged if
// the namespace it holds is not target.ID: the path could name another process's namespace by
// now, and the descriptor, not the path, is what setns enters or an ioctl reads. The caller
// closes it.
func OpenVerified(target Target) (int, error) {
	fd, err := unix.Open(target.Path, unix.O_RDONLY|unix.O_CLOEXEC, 0)
	if err != nil {
		return -1, fmt.Errorf("open network namespace: %w", err)
	}
	var st unix.Stat_t
	if err := unix.Fstat(fd, &st); err != nil {
		unix.Close(fd)
		return -1, fmt.Errorf("read network namespace: %w", err)
	}
	if got := identity(st); got != target.ID {
		unix.Close(fd)
		return -1, fmt.Errorf("%w: resolved %s, found %s", ErrNamespaceChanged, target.ID, got)
	}
	return fd, nil
}

// DialTimeout and DialKeepAlive match net/http's DefaultTransport, which the agent's
// own-namespace dials use. The dial holds a locked OS thread until it returns, so an
// unanswered address must not keep it for the kernel's connect timeout (minutes) when
// the caller's context sets no deadline.
const (
	DialTimeout   = 30 * time.Second
	DialKeepAlive = 30 * time.Second
)

// DialContext connects to address inside target's namespace. address must be an IP
// literal and port. It needs CAP_SYS_ADMIN, which the VM agent has as root.
// The socket keeps the namespace it was created in for its whole life, so reads and
// writes from any goroutine afterwards stay inside it.
func DialContext(ctx context.Context, target Target, network, address string) (net.Conn, error) {
	if err := checkNetwork(network); err != nil {
		return nil, err
	}
	if err := literalAddress(address); err != nil {
		return nil, err
	}
	var conn net.Conn
	err := inNamespace(target, func() error {
		// A literal address with one candidate dials on this goroutine, so the
		// socket is created on this thread, inside the namespace.
		c, err := (&net.Dialer{Timeout: DialTimeout, KeepAlive: DialKeepAlive}).DialContext(ctx, network, address)
		conn = c
		return err
	}, func() {
		if conn != nil {
			_ = conn.Close()
		}
	})
	if err != nil {
		return nil, err
	}
	return conn, nil
}

// Listen opens a TCP listener inside target's namespace. address must be an IP
// literal and port. Only processes in that namespace can connect to it, and the
// connections it accepts stay there.
func Listen(target Target, network, address string) (net.Listener, error) {
	if err := checkNetwork(network); err != nil {
		return nil, err
	}
	if err := literalAddress(address); err != nil {
		return nil, err
	}
	var listener net.Listener
	err := inNamespace(target, func() error {
		l, err := net.Listen(network, address)
		listener = l
		return err
	}, func() {
		if listener != nil {
			_ = listener.Close()
		}
	})
	if err != nil {
		return nil, err
	}
	return listener, nil
}

// inNamespace runs fn with its thread inside target's namespace. undo releases what
// fn made if the thread cannot return to the agent's own namespace.
//
// setns changes the calling OS thread only, so fn runs on a goroutine of its own,
// locked to its thread. A target named by path is opened and checked against target.ID
// before entering it; a FromFile target is entered through the descriptor it holds. If switching back fails, that goroutine returns still locked and the
// Go runtime ends the thread instead of reusing it in the wrong namespace. The
// caller's thread never moves.
func inNamespace(target Target, fn func() error, undo func()) error {
	done := make(chan error, 1)
	go func() { done <- onLockedThread(target, fn, undo) }()
	return <-done
}

// onLockedThread does the switch. It must run on a goroutine that ends when it
// returns.
func onLockedThread(target Target, fn func() error, undo func()) error {
	fd, release, err := target.descriptor()
	if err != nil {
		return err
	}
	defer release()

	runtime.LockOSThread()
	self, err := unix.Open("/proc/thread-self/ns/net", unix.O_RDONLY|unix.O_CLOEXEC, 0)
	if err != nil {
		runtime.UnlockOSThread()
		return fmt.Errorf("open own network namespace: %w", err)
	}
	defer unix.Close(self)
	if err := unix.Setns(fd, unix.CLONE_NEWNET); err != nil {
		runtime.UnlockOSThread()
		return fmt.Errorf("enter network namespace: %w", err)
	}
	fnErr := fn()
	if err := unix.Setns(self, unix.CLONE_NEWNET); err != nil {
		undo()
		// Thread stays locked on purpose: the goroutine ends, and the runtime ends the thread.
		return fmt.Errorf("return to own network namespace: %w", err)
	}
	runtime.UnlockOSThread()
	return fnErr
}
