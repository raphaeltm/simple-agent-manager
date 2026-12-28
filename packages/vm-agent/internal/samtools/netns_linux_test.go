//go:build linux

package samtools

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// fakeContainer starts a process in its own network namespace with loopback up, the way Docker
// starts a container's first process. It needs root; run with `go test -exec sudo`.
func fakeContainer(t *testing.T) *exec.Cmd {
	t.Helper()
	if os.Geteuid() != 0 {
		t.Skip("needs root to create a network namespace (go test -exec sudo)")
	}
	cmd := exec.Command("unshare", "--net", "sh", "-c", "ip link set lo up && exec sleep 300")
	if err := cmd.Start(); err != nil {
		t.Skipf("unshare unavailable: %v", err)
	}
	t.Cleanup(func() {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
	})
	// Wait until the child is in its own namespace with loopback up.
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		own, _ := NamespaceID("/proc/self/ns/net")
		child, err := NamespaceID("/proc/" + strconv.Itoa(cmd.Process.Pid) + "/ns/net")
		if err == nil && child != own && loopbackUp(cmd.Process.Pid) {
			return cmd
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatal("fake container did not get its own network namespace")
	return nil
}

func loopbackUp(pid int) bool {
	out, err := exec.Command("nsenter", "-t", strconv.Itoa(pid), "-n", "ip", "-o", "link", "show", "lo").Output()
	return err == nil && strings.Contains(string(out), "UP")
}

// dialInNamespace connects to addr from inside the namespace at nsPath, as a process in the
// container would. The socket is created inside the namespace and keeps it after the switch back.
func dialInNamespace(nsPath, addr string) (net.Conn, error) {
	target, err := unix.Open(nsPath, unix.O_RDONLY|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	defer unix.Close(target)
	runtime.LockOSThread()
	self, err := unix.Open("/proc/thread-self/ns/net", unix.O_RDONLY|unix.O_CLOEXEC, 0)
	if err != nil {
		runtime.UnlockOSThread()
		return nil, err
	}
	defer unix.Close(self)
	if err := unix.Setns(target, unix.CLONE_NEWNET); err != nil {
		runtime.UnlockOSThread()
		return nil, err
	}
	conn, dialErr := net.DialTimeout("tcp", addr, 5*time.Second)
	if err := unix.Setns(self, unix.CLONE_NEWNET); err != nil {
		return nil, err // thread stays locked and is discarded
	}
	runtime.UnlockOSThread()
	return conn, dialErr
}

func TestListenerInContainerNamespaceIsReachableOnlyFromInsideIt(t *testing.T) {
	container := fakeContainer(t)
	cp := newFakeControlPlane(t, nil)
	pid := container.Process.Pid
	inspect := func(context.Context, string) (int, error) { return pid, nil }

	ns, err := ResolveContainerNamespace(context.Background(), inspect, "c1")
	if err != nil {
		t.Fatal(err)
	}
	proxy, err := Open(Config{Transport: cp.Client().Transport}, ns.Path, func() (string, string, bool) {
		return cp.URL + "/mcp", "fixture-token-a", true
	})
	if err != nil {
		t.Fatalf("open in namespace: %v", err)
	}
	defer proxy.Close()
	if err := ns.Confirm(context.Background(), inspect, "c1"); err != nil {
		t.Fatalf("confirm: %v", err)
	}
	addr := strings.TrimSuffix(strings.TrimPrefix(proxy.URL(), "http://"), Path)

	// From the host (where the VM agent and everything outside the container run): nothing there.
	if conn, err := net.DialTimeout("tcp", addr, time.Second); err == nil {
		conn.Close()
		t.Fatal("SAM tools listener is reachable from the host namespace")
	} else if !errors.Is(err, syscall.ECONNREFUSED) {
		t.Fatalf("host dial error = %v, want connection refused", err)
	}

	// From inside the container: the call reaches SAM with the token added.
	client := &http.Client{Transport: &http.Transport{
		DialContext: func(ctx context.Context, network, a string) (net.Conn, error) {
			return dialInNamespace(ns.Path, a)
		},
	}}
	res, err := client.Post(proxy.URL(), "application/json", strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"tools/list"}`))
	if err != nil {
		t.Fatalf("request from inside the container: %v", err)
	}
	body, _ := io.ReadAll(res.Body)
	res.Body.Close()
	if res.StatusCode != http.StatusOK || !strings.Contains(string(body), `"ok":true`) {
		t.Fatalf("status = %d body = %q", res.StatusCode, body)
	}
	seen := cp.seen()
	if len(seen) != 1 || seen[0].auth != "Bearer fixture-token-a" {
		t.Fatal("control plane did not receive the call with the chat's token")
	}
}

// If the container ends while its listener is opened, its PID can be reused by another process.
// Confirm must notice.
func TestConfirmNoticesTheContainerWasReplaced(t *testing.T) {
	first := fakeContainer(t)
	second := fakeContainer(t)
	pid := first.Process.Pid
	inspect := func(context.Context, string) (int, error) { return pid, nil }

	ns, err := ResolveContainerNamespace(context.Background(), inspect, "c1")
	if err != nil {
		t.Fatal(err)
	}
	if err := ns.Confirm(context.Background(), inspect, "c1"); err != nil {
		t.Fatalf("control: unchanged container must confirm: %v", err)
	}
	pid = second.Process.Pid
	if err := ns.Confirm(context.Background(), inspect, "c1"); err == nil {
		t.Fatal("Confirm accepted a different container")
	}
	pid = 0
	if err := ns.Confirm(context.Background(), inspect, "c1"); err == nil {
		t.Fatal("Confirm accepted a stopped container")
	}
}
