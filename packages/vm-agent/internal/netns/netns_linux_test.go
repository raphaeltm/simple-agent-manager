//go:build linux

package netns

import (
	"bufio"
	"context"
	"errors"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func skipUnlessRequired(t *testing.T, reason string) {
	t.Helper()
	if os.Getenv("SAM_REQUIRE_ROOT_TESTS") == "1" {
		t.Fatal(reason)
	}
	t.Skip(reason)
}

// otherNamespace starts a process in its own network namespace with loopback up, the
// way RootlessKit's child holds the namespace containers live in. The child says
// "ready" once it is inside with loopback up, so nothing is read before then. It
// needs root; run with `go test -exec sudo`.
func otherNamespace(t *testing.T) Target {
	t.Helper()
	if os.Geteuid() != 0 {
		skipUnlessRequired(t, "needs root to create a network namespace (go test -exec sudo)")
	}
	cmd := exec.Command("unshare", "--net", "sh", "-c", "ip link set lo up && echo ready && exec sleep 300")
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		skipUnlessRequired(t, "unshare unavailable: "+err.Error())
	}
	t.Cleanup(func() {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
	})
	line, err := bufio.NewReader(stdout).ReadString('\n')
	if err != nil || strings.TrimSpace(line) != "ready" {
		t.Fatalf("helper process did not get its own network namespace: %q %v", line, err)
	}
	target, err := Identify("/proc/" + strconv.Itoa(cmd.Process.Pid) + "/ns/net")
	if err != nil {
		t.Fatal(err)
	}
	return target
}

// listenIn opens a listener on 127.0.0.1 inside target, as a container's server would.
func listenIn(t *testing.T, target Target) net.Listener {
	t.Helper()
	l, err := Listen(target, "tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen in namespace: %v", err)
	}
	t.Cleanup(func() { _ = l.Close() })
	go func() {
		for {
			conn, err := l.Accept()
			if err != nil {
				return
			}
			_, _ = conn.Write([]byte("inside\n"))
			_ = conn.Close()
		}
	}()
	return l
}

func readLine(t *testing.T, conn net.Conn) string {
	t.Helper()
	_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	buf := make([]byte, 64)
	n, _ := conn.Read(buf)
	return strings.TrimSpace(string(buf[:n]))
}

func TestNamespaceDialReachesAListenerInsideIt(t *testing.T) {
	target := otherNamespace(t)
	l := listenIn(t, target)
	addr := l.Addr().String()

	conn, err := DialContext(context.Background(), target, "tcp", addr)
	if err != nil {
		t.Fatalf("dial in namespace: %v", err)
	}
	defer conn.Close()
	if got := readLine(t, conn); got != "inside" {
		t.Fatalf("read %q, want the server inside the namespace", got)
	}

	// Control: the same address from the agent's own namespace is somebody else's
	// loopback, where nothing listens.
	if own, err := net.DialTimeout("tcp", addr, 2*time.Second); err == nil {
		_ = own.Close()
		t.Fatal("the namespace's listener answered from the host namespace")
	}
}

func TestNamespaceDialRefusesAChangedNamespace(t *testing.T) {
	target := otherNamespace(t)
	l := listenIn(t, target)
	stale := Target{Path: target.Path, ID: "0:0"}
	conn, err := DialContext(context.Background(), stale, "tcp", l.Addr().String())
	if conn != nil {
		_ = conn.Close()
	}
	if !errors.Is(err, ErrNamespaceChanged) {
		t.Fatalf("error = %v, want ErrNamespaceChanged", err)
	}
}

// After many dials no live thread of the agent is left inside the other namespace.
func TestNamespaceDialLeavesNoThreadInside(t *testing.T) {
	target := otherNamespace(t)
	l := listenIn(t, target)
	for i := 0; i < 50; i++ {
		conn, err := DialContext(context.Background(), target, "tcp", l.Addr().String())
		if err != nil {
			t.Fatalf("dial %d: %v", i, err)
		}
		_ = conn.Close()
	}
	// Give the runtime a moment to end any thread it is ending, then look at every
	// thread.
	deadline := time.Now().Add(2 * time.Second)
	for {
		inside := threadsIn(t, target.ID)
		if inside == 0 {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("%d agent threads are still inside the namespace", inside)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func threadsIn(t *testing.T, id string) int {
	t.Helper()
	tasks, err := filepath.Glob("/proc/self/task/*/ns/net")
	if err != nil || len(tasks) == 0 {
		t.Fatalf("list threads: %v", err)
	}
	n := 0
	for _, p := range tasks {
		target, err := Identify(p)
		if err == nil && target.ID == id {
			n++
		}
	}
	return n
}

func TestNamespaceDialHonoursTheContext(t *testing.T) {
	target := otherNamespace(t)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	conn, err := DialContext(ctx, target, "tcp", "10.255.255.1:80")
	if conn != nil {
		_ = conn.Close()
	}
	if err == nil {
		t.Fatal("dial with a cancelled context succeeded")
	}
}

func TestNamespaceListenAcceptsOnlyFromInside(t *testing.T) {
	target := otherNamespace(t)
	l, err := Listen(target, "tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen in namespace: %v", err)
	}
	defer l.Close()
	go func() {
		for {
			conn, err := l.Accept()
			if err != nil {
				return
			}
			_, _ = conn.Write([]byte("inside\n"))
			_ = conn.Close()
		}
	}()
	conn, err := DialContext(context.Background(), target, "tcp", l.Addr().String())
	if err != nil {
		t.Fatalf("dial from inside: %v", err)
	}
	if got := readLine(t, conn); got != "inside" {
		t.Fatalf("read %q", got)
	}
	_ = conn.Close()
	// Control: the agent's own namespace cannot reach it.
	if own, err := net.DialTimeout("tcp", l.Addr().String(), 2*time.Second); err == nil {
		_ = own.Close()
		t.Fatal("the listener answered from the host namespace")
	}
	if _, err := Listen(Target{Path: target.Path, ID: "0:0"}, "tcp", "127.0.0.1:0"); !errors.Is(err, ErrNamespaceChanged) {
		t.Fatalf("listen in a changed namespace: %v", err)
	}
}
