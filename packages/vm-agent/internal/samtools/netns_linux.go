//go:build linux

package samtools

import (
	"fmt"
	"net"
	"runtime"

	"golang.org/x/sys/unix"
)

// listenInNamespace opens a TCP listener on 127.0.0.1:port (0: any free port) inside the network namespace at nsPath and
// returns it. The namespace opened must have identity wantID (see NamespaceID); otherwise it fails
// with ErrNamespaceChanged before entering it. The socket belongs to that namespace for its whole life, wherever the goroutines that
// accept on it run, so only processes inside the namespace can connect. It needs CAP_SYS_ADMIN,
// which the VM agent has as root on a rented VM.
//
// setns changes the calling OS thread only, so the switch runs on a goroutine of its own, locked to
// its thread. If switching back fails, that goroutine returns still locked, and the Go runtime ends
// the thread instead of reusing it in the wrong namespace. The caller's thread never moves.
func listenInNamespace(nsPath, wantID string, port int) (net.Listener, error) {
	type result struct {
		listener net.Listener
		err      error
	}
	done := make(chan result, 1)
	go func() {
		listener, err := listenOnLockedThread(nsPath, wantID, port)
		done <- result{listener, err}
	}()
	r := <-done
	return r.listener, r.err
}

// listenOnLockedThread does the switch. It must run on a goroutine that ends when it returns.
func listenOnLockedThread(nsPath, wantID string, port int) (net.Listener, error) {
	target, err := unix.Open(nsPath, unix.O_RDONLY|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, fmt.Errorf("open network namespace: %w", err)
	}
	defer unix.Close(target)
	// Check the namespace this descriptor holds, which is the one setns enters: the path could name
	// another process's namespace by now.
	var st unix.Stat_t
	if err := unix.Fstat(target, &st); err != nil {
		return nil, fmt.Errorf("read network namespace: %w", err)
	}
	if got := namespaceID(st); got != wantID {
		return nil, fmt.Errorf("%w: resolved %s, found %s", ErrNamespaceChanged, wantID, got)
	}

	runtime.LockOSThread()
	self, err := unix.Open("/proc/thread-self/ns/net", unix.O_RDONLY|unix.O_CLOEXEC, 0)
	if err != nil {
		runtime.UnlockOSThread()
		return nil, fmt.Errorf("open own network namespace: %w", err)
	}
	defer unix.Close(self)
	if err := unix.Setns(target, unix.CLONE_NEWNET); err != nil {
		runtime.UnlockOSThread()
		return nil, fmt.Errorf("enter network namespace: %w", err)
	}
	listener, listenErr := net.Listen("tcp", loopbackAddress(port))
	if err := unix.Setns(self, unix.CLONE_NEWNET); err != nil {
		if listener != nil {
			_ = listener.Close()
		}
		// Thread stays locked on purpose: the goroutine ends, and the runtime ends the thread.
		return nil, fmt.Errorf("return to own network namespace: %w", err)
	}
	runtime.UnlockOSThread()
	if listenErr != nil {
		return nil, fmt.Errorf("listen in network namespace: %w", listenErr)
	}
	return listener, nil
}

// NamespaceID identifies the network namespace at nsPath (device and inode), so a caller can tell
// whether a container's namespace is still the one its listener was opened in.
func NamespaceID(nsPath string) (string, error) {
	var st unix.Stat_t
	if err := unix.Stat(nsPath, &st); err != nil {
		return "", err
	}
	return namespaceID(st), nil
}

func namespaceID(st unix.Stat_t) string { return fmt.Sprintf("%d:%d", st.Dev, st.Ino) }
