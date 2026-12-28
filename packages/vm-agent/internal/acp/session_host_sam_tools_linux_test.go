//go:build linux

package acp

import (
	"context"
	"os"
	"os/exec"
	"strconv"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/samtools"
)

// startNetnsProcess starts a process in its own network namespace with loopback up, as Docker
// starts a container's first process. Needs root (go test -exec sudo).
func startNetnsProcess(t *testing.T) int {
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
	own, _ := samtools.NamespaceID("/proc/self/ns/net")
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if id, err := samtools.NamespaceID("/proc/" + strconv.Itoa(cmd.Process.Pid) + "/ns/net"); err == nil && id != own {
			if exec.Command("nsenter", "-t", strconv.Itoa(cmd.Process.Pid), "-n", "ip", "link", "show", "lo", "up").Run() == nil {
				return cmd.Process.Pid
			}
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatal("process did not get its own network namespace")
	return 0
}

// A rebuilt or restarted container has a new network namespace. The next agent start must open a
// listener in the new one and close the old one, through the real namespace listener.
func TestSamToolsProxy_ReplacedContainerGetsANewListener(t *testing.T) {
	first, second := startNetnsProcess(t), startNetnsProcess(t)
	pid := first
	f := newSamToolsFixture(t, func(c *SamToolsConfig) {
		c.Proxy.Listen = nil // the real setns listener
		c.Inspector = func(context.Context, string) (int, error) { return pid, nil }
	})
	f.start(t, "")
	if !f.host.AgentUsesSamToolsProxy() {
		t.Fatal("control: first start must be proxied")
	}
	f.host.samTools.mu.Lock()
	oldProxy, oldNamespace := f.host.samTools.proxy, f.host.samTools.namespace
	f.host.samTools.mu.Unlock()

	pid = second // the container was rebuilt
	f.host.mu.Lock()
	f.host.stopCurrentAgentLocked()
	f.host.mu.Unlock()
	f.start(t, "fixture-session")

	f.host.samTools.mu.Lock()
	newProxy, newNamespace := f.host.samTools.proxy, f.host.samTools.namespace
	f.host.samTools.mu.Unlock()
	if newProxy == nil || newProxy == oldProxy || newNamespace == oldNamespace || !f.host.AgentUsesSamToolsProxy() {
		t.Fatal("rebuilt container did not get its own listener")
	}
	if err := oldProxy.Shutdown(context.Background()); err != nil {
		t.Fatalf("old listener was not closed cleanly: %v", err)
	}
}
