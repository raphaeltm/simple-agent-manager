//go:build linux

package samtools

import (
	"fmt"
	"net"
	"runtime"

	"golang.org/x/sys/unix"
)

// listenInNamespace opens a TCP listener on 127.0.0.1 inside the network namespace at nsPath and
// returns it. The socket belongs to that namespace for its whole life, wherever the goroutines that
// accept on it run, so only processes inside the namespace can connect. It needs CAP_SYS_ADMIN,
// which the VM agent has as root on a rented VM.
//
// setns changes the calling OS thread only, so the goroutine is locked to its thread for the
// switch. If switching back fails, the thread is left locked: when the goroutine returns, the Go
// runtime then ends that thread instead of reusing it in the wrong namespace.
func listenInNamespace(nsPath string) (net.Listener, error) {
	target, err := unix.Open(nsPath, unix.O_RDONLY|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, fmt.Errorf("open network namespace: %w", err)
	}
	defer unix.Close(target)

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
	listener, listenErr := net.Listen("tcp", "127.0.0.1:0")
	if err := unix.Setns(self, unix.CLONE_NEWNET); err != nil {
		if listener != nil {
			_ = listener.Close()
		}
		// Thread stays locked on purpose; see the doc comment.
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
	return fmt.Sprintf("%d:%d", st.Dev, st.Ino), nil
}
