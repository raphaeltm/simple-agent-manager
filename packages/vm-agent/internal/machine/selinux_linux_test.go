package machine

import (
	"errors"
	"net"
	"runtime"
	"sync"
	"syscall"
	"testing"
)

func TestSELinuxBrokerContextNeverLabelsAnUnrelatedSocket(t *testing.T) {
	old := runtime.GOMAXPROCS(1)
	defer runtime.GOMAXPROCS(old)
	var mu sync.Mutex
	labels := map[int]string{}
	current := func() (string, error) {
		mu.Lock()
		defer mu.Unlock()
		if label := labels[syscall.Gettid()]; label != "" {
			return label, nil
		}
		return "owner", nil
	}
	set := func(next string) error { mu.Lock(); defer mu.Unlock(); labels[syscall.Gettid()] = next; return nil }
	entered, release, done := make(chan struct{}), make(chan struct{}), make(chan error, 1)
	go func() {
		_, err := listenWithSocketLabel("broker", "unix", "unused", socketLabelOps{current, set, func(string, string) (net.Listener, error) {
			close(entered)
			<-release
			return nil, errors.New("controlled listen failure")
		}})
		done <- err
	}()
	<-entered
	// This is another goroutine while the listener's thread has a temporary label and is blocked.
	// A process-global context fake would miss the OS-thread boundary that the production API uses.
	got, err := current()
	close(release)
	if <-done == nil {
		t.Fatal("controlled listen failure was lost")
	}
	if err != nil || got != "owner" {
		t.Fatalf("unrelated socket would inherit %q: %v", got, err)
	}
}

func TestSELinuxRestoreFailureDoesNotReuseItsThread(t *testing.T) {
	old := runtime.GOMAXPROCS(1)
	defer runtime.GOMAXPROCS(old)
	var tid int
	_, err := listenWithSocketLabel("broker", "unix", "unused", socketLabelOps{
		current: func() (string, error) { tid = syscall.Gettid(); return "owner", nil },
		set: func(next string) error {
			if next == "owner" {
				return errors.New("controlled restore failure")
			}
			return nil
		},
		listen: func(string, string) (net.Listener, error) { return nil, errors.New("controlled listen failure") },
	})
	if err == nil {
		t.Fatal("accepted a failed restoration")
	}
	// Go may park its initial OS thread rather than remove it from /proc. The safety property is
	// that unrelated work never runs on that contaminated thread, not that its kernel task vanishes.
	for range 100 {
		seen := make(chan int, 1)
		go func() { runtime.LockOSThread(); current := syscall.Gettid(); runtime.UnlockOSThread(); seen <- current }()
		if got := <-seen; got == tid {
			t.Fatal("unrelated work reused the thread with an un-restored socket context")
		}
	}
}
