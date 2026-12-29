//go:build linux

package acp

import (
	"context"
	"errors"
	"net"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"

	"github.com/workspace/vm-agent/internal/samtools"
)

// startNetnsProcess starts a process in its own network namespace with loopback up, as Docker
// starts a container's first process. Needs root (go test -exec sudo).
func startNetnsProcess(t *testing.T) int {
	t.Helper()
	if os.Geteuid() != 0 {
		skipUnlessRequired(t, "needs root to create a network namespace (go test -exec sudo)")
	}
	cmd := exec.Command("unshare", "--net", "sh", "-c", "ip link set lo up && exec sleep 300")
	if err := cmd.Start(); err != nil {
		skipUnlessRequired(t, "unshare unavailable: "+err.Error())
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
	// The old listener is gone from the first container's namespace, not just forgotten.
	oldAddr := "127.0.0.1:" + strconv.Itoa(oldProxy.Port())
	if conn, err := dialInNetns(first, oldAddr); err == nil {
		conn.Close()
		t.Fatal("old listener still accepts connections in the first container")
	} else if !errors.Is(err, syscall.ECONNREFUSED) {
		t.Fatalf("dial old listener: %v, want connection refused", err)
	}
	// Control: the new listener does accept in the second container.
	conn, err := dialInNetns(second, "127.0.0.1:"+strconv.Itoa(newProxy.Port()))
	if err != nil {
		t.Fatalf("control: new listener unreachable in the second container: %v", err)
	}
	conn.Close()
}

// A devcontainer started with the VM's own network: a listener there would be reachable from the
// host, so the start falls back with its own reason. The real own namespace and the real Open.
func TestSamToolsProxy_HostNetworkContainerIsRefused(t *testing.T) {
	own, err := samtools.NamespaceID("/proc/self/ns/net")
	if err != nil {
		t.Skipf("own network namespace unreadable: %v", err)
	}
	f := newSamToolsFixture(t, func(c *SamToolsConfig) {
		c.Proxy.Listen = nil
		c.HostNamespaceID = own // the inspector reports this process, which is on the host network
	})
	f.start(t, "")
	if f.host.AgentUsesSamToolsProxy() || f.host.SamToolsProxyPort() != 0 {
		t.Fatal("a host-network container got the proxy")
	}
	f.assertDirectConfig(t)
	f.assertFallbackReported(t, samToolsFallbackHostNetwork)
}

// The same container in SAM AI proxy mode: no listener is possible, so the agent does not start and
// the chat says what to change in the repository.
func TestAIRoute_HostNetworkContainerIsRefused(t *testing.T) {
	own, err := samtools.NamespaceID("/proc/self/ns/net")
	if err != nil {
		t.Skipf("own network namespace unreadable: %v", err)
	}
	f := newAIRouteFixture(t, func(c *SamToolsConfig) {
		c.Proxy.Listen = nil
		c.HostNamespaceID = own
	})
	h := aiHarnesses[0]
	f.assertRefused(t, f.startAgentAs(h.agentType, f.samAICredential(h)), samToolsFallbackHostNetwork, "network_mode: host")
}

// A person's own sign-in in the same container starts as before the route, for now
// (tasks/backlog/2026-12-28-sam-tools-proxy-fail-closed.md).
func TestAIRoute_HostNetworkOwnSignInsTemporarilyFallBack_PendingFailClosed(t *testing.T) {
	own, err := samtools.NamespaceID("/proc/self/ns/net")
	if err != nil {
		t.Skipf("own network namespace unreadable: %v", err)
	}
	for _, s := range ownSignIns() {
		t.Run(s.name, func(t *testing.T) {
			f := newOwnSignInFixture(t, func(c *SamToolsConfig) {
				c.Proxy.Listen = nil
				c.HostNamespaceID = own
			})
			f.host.SetMcpServers(nil)
			f.assertFellBack(t, s, f.start(t, s), samToolsFallbackHostNetwork, "warn", "devcontainer")
		})
	}
}

// On a node whose workspaces run on the Docker user's daemon, a host-networked devcontainer shares
// that daemon's namespace, not the VM's, and so does every other host-networked container on the
// node. A listener there would serve them all, so the start falls back as for the VM's network.
func TestSamToolsProxy_ContainerInTheDaemonsSharedNamespaceIsRefused(t *testing.T) {
	own, err := samtools.NamespaceID("/proc/self/ns/net")
	if err != nil {
		t.Skipf("own network namespace unreadable: %v", err)
	}
	f := newSamToolsFixture(t, func(c *SamToolsConfig) {
		// The "container" is this process, so the shared namespace is this process's namespace.
		c.SharedNamespaceID = func() (string, error) { return own, nil }
	})
	f.start(t, "")
	if f.host.AgentUsesSamToolsProxy() || f.host.SamToolsProxyPort() != 0 {
		t.Fatal("a container in the daemon's shared namespace got the proxy")
	}
	f.assertDirectConfig(t)
	f.assertFallbackReported(t, samToolsFallbackHostNetwork)
}

// Control: on the same kind of node, a container with a namespace of its own is still proxied, and
// a node on root's daemon (no shared namespace) is unaffected.
func TestSamToolsProxy_ContainerOutsideTheSharedNamespaceIsProxied(t *testing.T) {
	for name, shared := range map[string]func() (string, error){
		"another namespace is shared":     func() (string, error) { return "4026531840:4026532999", nil },
		"no shared namespace on the node": func() (string, error) { return "", nil },
	} {
		t.Run(name, func(t *testing.T) {
			f := newSamToolsFixture(t, func(c *SamToolsConfig) { c.SharedNamespaceID = shared })
			f.start(t, "")
			if !f.host.AgentUsesSamToolsProxy() || f.host.SamToolsProxyPort() == 0 {
				t.Fatal("a container with its own namespace must be proxied")
			}
		})
	}
}

// If the daemon's namespace cannot be read, the start cannot tell whether the container shares it.
// Falling back would hand the token to the container, so SAM tools are withheld.
func TestSamToolsProxy_UnreadableSharedNamespaceWithholdsSamTools(t *testing.T) {
	f := newSamToolsFixture(t, func(c *SamToolsConfig) {
		c.SharedNamespaceID = func() (string, error) { return "", errors.New("daemon child not running") }
	})
	f.start(t, "")
	f.assertWithheld(t, samToolsFallbackNamespaceUnresolved)
}

// dialInNetns connects to addr from inside the network namespace of pid.
func dialInNetns(pid int, addr string) (net.Conn, error) {
	type result struct {
		conn net.Conn
		err  error
	}
	done := make(chan result, 1)
	go func() {
		target, err := unix.Open("/proc/"+strconv.Itoa(pid)+"/ns/net", unix.O_RDONLY|unix.O_CLOEXEC, 0)
		if err != nil {
			done <- result{nil, err}
			return
		}
		defer unix.Close(target)
		runtime.LockOSThread() // never unlocked: the goroutine ends and the runtime drops the thread
		if err := unix.Setns(target, unix.CLONE_NEWNET); err != nil {
			done <- result{nil, err}
			return
		}
		conn, err := net.DialTimeout("tcp", addr, 5*time.Second)
		done <- result{conn, err}
	}()
	r := <-done
	return r.conn, r.err
}

// skipUnlessRequired skips a test that needs root and unshare, except in CI's root step
// (SAM_REQUIRE_ROOT_TESTS=1), where a missing prerequisite must fail rather than pass silently.
func skipUnlessRequired(t *testing.T, reason string) {
	t.Helper()
	if os.Getenv("SAM_REQUIRE_ROOT_TESTS") == "1" {
		t.Fatal(reason)
	}
	t.Skip(reason)
}
