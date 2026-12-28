//go:build linux

package server

import (
	"bufio"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"testing"

	"github.com/workspace/vm-agent/internal/netns"
)

type fixedNetwork struct{ target netns.Target }

func (n fixedNetwork) NetworkNamespace() (netns.Target, error) { return n.target, nil }

// containerNamespace starts a process in its own network namespace with loopback up
// and serves HTTP on 127.0.0.1 inside it, as a container's dev server would on a
// rootless node. It needs root; CI runs it with SAM_REQUIRE_ROOT_TESTS=1.
func containerNamespace(t *testing.T) (netns.Target, string) {
	t.Helper()
	target := bareNamespace(t)
	l, err := netns.Listen(target, "tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen inside the namespace: %v", err)
	}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, "from the container namespace")
	})}
	go func() { _ = srv.Serve(l) }()
	t.Cleanup(func() { _ = srv.Close() })
	return target, "http://" + l.Addr().String()
}

// bareNamespace starts a process in its own network namespace with loopback up and
// returns the namespace, as RootlessKit's child holds it.
func bareNamespace(t *testing.T) netns.Target {
	t.Helper()
	if os.Geteuid() != 0 {
		if os.Getenv("SAM_REQUIRE_ROOT_TESTS") == "1" {
			t.Fatal("needs root to create a network namespace")
		}
		t.Skip("needs root to create a network namespace (go test -exec sudo)")
	}
	cmd := exec.Command("unshare", "--net", "sh", "-c", "ip link set lo up && echo ready && exec sleep 300")
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatalf("unshare: %v", err)
	}
	t.Cleanup(func() {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
	})
	// The child says "ready" once it is inside its namespace with loopback up.
	if line, err := bufio.NewReader(stdout).ReadString('\n'); err != nil || strings.TrimSpace(line) != "ready" {
		t.Fatalf("helper process did not get its own network namespace: %q %v", line, err)
	}
	target, err := netns.Identify("/proc/" + strconv.Itoa(cmd.Process.Pid) + "/ns/net")
	if err != nil {
		t.Fatal(err)
	}
	return target
}

func TestWorkspaceNetworkPortProxyReachesAContainerNamespace(t *testing.T) {
	target, backendURL := containerNamespace(t)

	s := networkTestServer()
	s.SetWorkspaceNetwork(fixedNetwork{target: target})
	rr := httptest.NewRecorder()
	s.servePortProxy(rr, httptest.NewRequest(http.MethodGet, backendURL+"/", nil), "ws-1", 3000, backendURL, "/")
	if rr.Code != http.StatusOK || rr.Body.String() != "from the container namespace" {
		t.Fatalf("status %d body %q, want the server inside the namespace", rr.Code, rr.Body.String())
	}

	// Control: a node on root's daemon dials from the agent's namespace, where the
	// address leads nowhere.
	root := networkTestServer()
	rr = httptest.NewRecorder()
	root.servePortProxy(rr, httptest.NewRequest(http.MethodGet, backendURL+"/", nil), "ws-1", 3000, backendURL, "/")
	if rr.Code != http.StatusBadGateway {
		t.Fatalf("root-daemon proxy status %d, want 502 from the agent's own namespace", rr.Code)
	}
}
