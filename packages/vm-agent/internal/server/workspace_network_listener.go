package server

import (
	"errors"
	"log/slog"
	"net"
	"net/http"
	"strconv"
	"time"

	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/netns"
)

// A container's git credential helper calls the agent at its network's gateway on the
// agent's port (bootstrap.go, the helper script). On root's daemon that gateway is the
// VM itself. On a rootless node it is inside RootlessKit's namespace, where the agent's
// main listener does not exist, so the agent opens a second listener there that serves
// the git credential endpoint and nothing else.

// namespaceListener is a listener open in one namespace, by that namespace's identity.
type namespaceListener struct {
	id     string
	server *http.Server
	ended  chan struct{} // closed when the server stops serving, for any reason
}

func (l *namespaceListener) serving() bool {
	select {
	case <-l.ended:
		return false
	default:
		return true
	}
}

// startWorkspaceNetworkListener runs the in-namespace listener for the server's
// lifetime. It does nothing on a node whose containers share the agent's namespace.
func (s *Server) startWorkspaceNetworkListener() {
	box := s.workspaceNetwork.Load()
	if box == nil || s.config == nil {
		return
	}
	interval := s.config.Docker.NamespaceCheckInterval
	if interval <= 0 {
		interval = config.DefaultNamespaceCheckInterval
	}
	go s.runWorkspaceNetworkListener(box, interval)
}

// runWorkspaceNetworkListener keeps the listener in the daemon's current namespace. The
// daemon replaces its namespace when it restarts, and the daemon may not be up yet when
// the agent starts, so the namespace is checked again every interval. It stops, and
// closes the listener, when the server stops.
func (s *Server) runWorkspaceNetworkListener(box *workspaceNetworkBox, interval time.Duration) {
	var current *namespaceListener
	lastProblem := ""
	defer func() {
		if current != nil {
			_ = current.server.Close()
		}
	}()
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		var problem string
		current, problem = s.refreshWorkspaceNetworkListener(box, current)
		// Report a problem once, not every interval.
		if problem != lastProblem && problem != "" {
			slog.Warn("Git credential listener for containers is not available", "reason", problem)
		}
		lastProblem = problem
		select {
		case <-s.done:
			return
		case <-ticker.C:
		}
	}
}

// refreshWorkspaceNetworkListener returns the listener to keep, opening one in the
// current namespace when the namespace changed, none is open, or the open one stopped
// serving. A namespace that cannot be found leaves the current listener alone: it may
// still be the right one.
func (s *Server) refreshWorkspaceNetworkListener(box *workspaceNetworkBox, current *namespaceListener) (*namespaceListener, string) {
	target, err := box.network.NetworkNamespace()
	if err != nil {
		return current, err.Error()
	}
	defer target.Close()
	if current != nil && current.id == target.ID && current.serving() {
		return current, ""
	}
	if current != nil {
		_ = current.server.Close()
		slog.Info("Docker daemon namespace changed; moving the git credential listener", "from", current.id, "to", target.ID)
		current = nil
	}
	address := net.JoinHostPort("0.0.0.0", strconv.Itoa(s.config.Port))
	listener, err := netns.Listen(target, "tcp", address)
	if err != nil {
		return nil, err.Error()
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /git-credential", s.handleGitCredential)
	server := &http.Server{
		Handler:     mux,
		ReadTimeout: s.config.HTTPReadTimeout,
		IdleTimeout: s.config.HTTPIdleTimeout,
	}
	opened := &namespaceListener{id: target.ID, server: server, ended: make(chan struct{})}
	go func() {
		defer close(opened.ended)
		// Serve and ServeTLS leave the listener open when they fail before serving (a
		// certificate that cannot be loaded), and the next refresh would then fail with
		// "address in use". Closing an already closed listener is harmless.
		defer func() { _ = listener.Close() }()
		var serveErr error
		if s.config.TLSEnabled {
			serveErr = server.ServeTLS(listener, s.config.TLSCertPath, s.config.TLSKeyPath)
		} else {
			serveErr = server.Serve(listener)
		}
		if serveErr != nil && !errors.Is(serveErr, http.ErrServerClosed) {
			slog.Error("Git credential listener for containers stopped", "error", serveErr)
		}
	}()
	slog.Info("Git credential listener for containers open in the Docker daemon's namespace", "address", address, "namespace", target.ID)
	return opened, ""
}
