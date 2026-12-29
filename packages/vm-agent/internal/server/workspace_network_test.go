package server

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"sync/atomic"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/netns"
)

// unresolvableNetwork stands for a node whose container namespace cannot be found.
// It counts lookups, so a test sees the dial went through it.
type unresolvableNetwork struct{ lookups atomic.Int32 }

func (n *unresolvableNetwork) NetworkNamespace() (netns.Target, error) {
	n.lookups.Add(1)
	return netns.Target{}, errors.New("RootlessKit child is not running")
}

func countingBackend(t *testing.T) (*httptest.Server, *atomic.Int32) {
	t.Helper()
	var hits atomic.Int32
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		hits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(backend.Close)
	return backend, &hits
}

func networkTestServer() *Server {
	return &Server{config: &config.Config{
		ControlPlaneURL:        "https://api.example.com",
		MCPShortCommandTimeout: 5 * time.Second,
	}}
}

// On a rootless node the backend on the agent's own loopback stands for an address
// the containers do not have. Every container-bound path must go through the
// namespace, so with the namespace unresolvable it must not be reached at all.
func TestWorkspaceNetworkCarriesEveryContainerDial(t *testing.T) {
	type path struct {
		name    string
		reached func(s *Server, backendURL string) bool
	}
	paths := []path{
		{"port proxy", func(s *Server, backendURL string) bool {
			rr := httptest.NewRecorder()
			s.servePortProxy(rr, httptest.NewRequest(http.MethodGet, backendURL+"/x", nil), "ws-1", 3000, backendURL, "/x")
			return rr.Code == http.StatusOK
		}},
		{"local forward", func(s *Server, backendURL string) bool {
			rr := httptest.NewRecorder()
			s.serveLocalForwardProxy(rr, httptest.NewRequest(http.MethodGet, backendURL+"/x", nil), backendURL, "/x", "localhost:3000")
			return rr.Code == http.StatusOK
		}},
		{"expose_port listening check", func(s *Server, backendURL string) bool {
			u, _ := url.Parse(backendURL)
			port, _ := strconv.Atoi(u.Port())
			return s.workspacePortAnswers(context.Background(), "ws-1", port)
		}},
	}
	for _, p := range paths {
		t.Run(p.name+" on root's daemon dials from the agent's namespace", func(t *testing.T) {
			backend, hits := countingBackend(t)
			s := networkTestServer()
			if !p.reached(s, backend.URL) {
				t.Fatal("the backend was not reached")
			}
			if p.name != "expose_port listening check" && hits.Load() != 1 {
				t.Fatalf("backend hits = %d, want 1", hits.Load())
			}
		})
		t.Run(p.name+" on a rootless node dials only inside the namespace", func(t *testing.T) {
			backend, hits := countingBackend(t)
			s := networkTestServer()
			network := &unresolvableNetwork{}
			s.SetWorkspaceNetwork(network)
			if p.reached(s, backend.URL) {
				t.Fatal("reached an address in the agent's own namespace")
			}
			if hits.Load() != 0 {
				t.Fatalf("backend hits = %d, want 0", hits.Load())
			}
			if network.lookups.Load() == 0 {
				t.Fatal("the dial did not ask for the workspace namespace")
			}
		})
	}
}

func TestSetWorkspaceNetworkNilKeepsTheAgentNamespace(t *testing.T) {
	s := networkTestServer()
	s.SetWorkspaceNetwork(&unresolvableNetwork{})
	s.SetWorkspaceNetwork(nil)
	if s.workspaceProxyTransport() != nil {
		t.Fatal("proxy transport is set after clearing the workspace network")
	}
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	conn, err := s.dialWorkspace(context.Background(), "tcp", l.Addr().String())
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	_ = conn.Close()
}

// A namespace that cannot be found (the daemon not up yet, or restarting) keeps the
// listener the agent has and says why.
func TestWorkspaceNetworkListenerKeepsItsListenerWhileTheNamespaceIsMissing(t *testing.T) {
	s := networkTestServer()
	s.SetWorkspaceNetwork(&unresolvableNetwork{})
	kept := &namespaceListener{id: "5:1", server: &http.Server{}, ended: make(chan struct{})}
	got, problem := s.refreshWorkspaceNetworkListener(s.workspaceNetwork.Load(), kept)
	if got != kept || problem == "" {
		t.Fatalf("got %v, problem %q; want the same listener and a reason", got, problem)
	}
}

// On root's daemon the containers reach the main listener, so no second one is opened.
func TestWorkspaceNetworkListenerIsNotStartedOnRootsDaemon(t *testing.T) {
	s := networkTestServer()
	s.done = make(chan struct{})
	s.startWorkspaceNetworkListener() // must return without starting anything
	if s.workspaceNetwork.Load() != nil {
		t.Fatal("workspace network set on a root-daemon server")
	}
}
