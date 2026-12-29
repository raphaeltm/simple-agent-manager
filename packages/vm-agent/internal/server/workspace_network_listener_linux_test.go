//go:build linux

package server

import (
	"context"
	"net"
	"net/http"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/netns"
)

// switchableNetwork models RootlessKit's namespace, which a daemon restart replaces.
type switchableNetwork struct {
	mu     sync.Mutex
	target netns.Target
}

func (n *switchableNetwork) set(target netns.Target) {
	n.mu.Lock()
	n.target = target
	n.mu.Unlock()
}

func (n *switchableNetwork) NetworkNamespace() (netns.Target, error) {
	n.mu.Lock()
	defer n.mu.Unlock()
	return n.target, nil
}

const credentialListenerTestPort = 18443

// getFrom sends GET path to the agent port from inside target, as a container's git
// credential helper does, and returns the status code, or 0 if nothing answered.
func getFrom(t *testing.T, target netns.Target, path string) int {
	t.Helper()
	client := &http.Client{
		Timeout: 3 * time.Second,
		Transport: &http.Transport{DialContext: func(ctx context.Context, network, address string) (net.Conn, error) {
			return netns.DialContext(ctx, target, network, address)
		}},
	}
	resp, err := client.Get("http://127.0.0.1:" + strconv.Itoa(credentialListenerTestPort) + path)
	if err != nil {
		return 0
	}
	_ = resp.Body.Close()
	return resp.StatusCode
}

func credentialListenerServer(network WorkspaceNetwork) *Server {
	s := networkTestServer()
	s.config.Port = credentialListenerTestPort
	s.done = make(chan struct{})
	s.SetWorkspaceNetwork(network)
	return s
}

func TestWorkspaceNetworkGitCredentialListenerServesOnlyContainers(t *testing.T) {
	target := bareNamespace(t)
	s := credentialListenerServer(fixedNetwork{target: target})
	current, problem := s.refreshWorkspaceNetworkListener(s.workspaceNetwork.Load(), nil)
	if current == nil {
		t.Fatalf("no listener: %s", problem)
	}
	defer current.server.Close()

	// The endpoint answers from inside: unauthorized, because the request carries no
	// exchange token, which shows the git credential handler itself ran.
	if got := getFrom(t, target, "/git-credential?workspaceId=ws-1"); got != http.StatusUnauthorized {
		t.Fatalf("git-credential from inside = %d, want 401 from the handler", got)
	}
	// Nothing else of the agent is served there.
	if got := getFrom(t, target, "/health"); got != http.StatusNotFound {
		t.Fatalf("/health from inside = %d, want 404", got)
	}
	// Control: the listener is not in the agent's own namespace.
	if conn, err := net.DialTimeout("tcp", "127.0.0.1:"+strconv.Itoa(credentialListenerTestPort), time.Second); err == nil {
		_ = conn.Close()
		t.Fatal("the in-namespace listener answered in the agent's namespace")
	}
}

func TestWorkspaceNetworkGitCredentialListenerFollowsADaemonRestart(t *testing.T) {
	first, second := bareNamespace(t), bareNamespace(t)
	network := &switchableNetwork{target: first}
	s := credentialListenerServer(network)
	box := s.workspaceNetwork.Load()

	current, problem := s.refreshWorkspaceNetworkListener(box, nil)
	if current == nil {
		t.Fatalf("no listener: %s", problem)
	}
	if got := getFrom(t, first, "/git-credential"); got != http.StatusUnauthorized {
		t.Fatalf("first namespace = %d, want 401", got)
	}
	// Same namespace: the listener is kept, not reopened.
	if again, _ := s.refreshWorkspaceNetworkListener(box, current); again != current {
		t.Fatal("an unchanged namespace reopened the listener")
	}

	network.set(second)
	moved, problem := s.refreshWorkspaceNetworkListener(box, current)
	if moved == nil || moved == current {
		t.Fatalf("listener did not move: %s", problem)
	}
	defer moved.server.Close()
	if got := getFrom(t, second, "/git-credential"); got != http.StatusUnauthorized {
		t.Fatalf("new namespace = %d, want 401", got)
	}
	if got := getFrom(t, first, "/git-credential"); got != 0 {
		t.Fatalf("old namespace still answers with %d", got)
	}
}

func TestWorkspaceNetworkGitCredentialListenerReopensAfterItStops(t *testing.T) {
	target := bareNamespace(t)
	s := credentialListenerServer(fixedNetwork{target: target})
	box := s.workspaceNetwork.Load()
	current, _ := s.refreshWorkspaceNetworkListener(box, nil)
	if current == nil {
		t.Fatal("no listener")
	}
	_ = current.server.Close()
	<-current.ended
	reopened, problem := s.refreshWorkspaceNetworkListener(box, current)
	if reopened == nil || reopened == current {
		t.Fatalf("a stopped listener was kept: %s", problem)
	}
	defer reopened.server.Close()
	if got := getFrom(t, target, "/git-credential"); got != http.StatusUnauthorized {
		t.Fatalf("reopened listener = %d, want 401", got)
	}
}

func TestWorkspaceNetworkGitCredentialListenerClosesWhenTheServerStops(t *testing.T) {
	target := bareNamespace(t)
	s := credentialListenerServer(fixedNetwork{target: target})
	s.config.Docker.NamespaceCheckInterval = 20 * time.Millisecond
	s.startWorkspaceNetworkListener()

	deadline := time.Now().Add(3 * time.Second)
	for getFrom(t, target, "/git-credential") != http.StatusUnauthorized {
		if time.Now().After(deadline) {
			t.Fatal("listener never opened")
		}
		time.Sleep(20 * time.Millisecond)
	}
	close(s.done)
	deadline = time.Now().Add(3 * time.Second)
	for getFrom(t, target, "/git-credential") != 0 {
		if time.Now().After(deadline) {
			t.Fatal("listener still answers after the server stopped")
		}
		time.Sleep(20 * time.Millisecond)
	}
}
