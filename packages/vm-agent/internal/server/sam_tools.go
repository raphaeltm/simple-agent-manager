package server

import (
	"log/slog"
	"net/http"

	"github.com/workspace/vm-agent/internal/acp"
	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/samtools"
)

// samToolsConfig turns the local SAM tools proxy on for devcontainer agents. A standalone agent
// (Instant, a person's machine) shares its user with the coding agent, and each of those runtimes
// gets the proxy in its own slice (idea 01MAXAHEFM7GTP8V7VBYKQZ26A).
func samToolsConfig(cfg *config.Config) acp.SamToolsConfig {
	return acp.SamToolsConfig{
		Enabled: cfg.SamToolsProxyEnabled && !cfg.IsStandaloneMode(),
		Proxy: samtools.Config{
			Transport:         config.NewSamToolsProxyTransport(cfg.SamToolsProxyResponseHeaderTimeout, cfg.SamToolsProxyMaxIdleConnsPerHost),
			ReadHeaderTimeout: cfg.SamToolsProxyReadHeaderTimeout,
		},
		Inspector:      samtools.DockerInspector(acp.DefaultDockerExecutable),
		InspectTimeout: config.DefaultSamToolsProxyInspectTimeout,
	}
}

// isSamToolsProxyPort reports whether port is the SAM tools listener of any chat in the workspace.
// That listener takes no credential (whatever reaches it acts as the chat), so no path that relays
// traffic into a workspace may reach it, whatever address it targets. Refused by identity: the
// port is random, so no range check could cover it.
func (s *Server) isSamToolsProxyPort(workspaceID string, port int) bool {
	if port <= 0 {
		return false
	}
	portOf := (*acp.SessionHost).SamToolsProxyPort
	if s.samToolsPortOfForTest != nil {
		portOf = s.samToolsPortOfForTest
	}
	prefix := workspaceID + ":"
	s.sessionHostMu.Lock()
	defer s.sessionHostMu.Unlock()
	for key, host := range s.sessionHosts {
		if len(key) > len(prefix) && key[:len(prefix)] == prefix && host != nil && portOf(host) == port {
			return true
		}
	}
	return false
}

// refuseSamToolsProxyPort answers 403 and reports true when port is a SAM tools listener of the
// workspace.
func (s *Server) refuseSamToolsProxyPort(w http.ResponseWriter, workspaceID string, port int, via string) bool {
	if !s.isSamToolsProxyPort(workspaceID, port) {
		return false
	}
	slog.Warn("Relay refused: target is a chat's SAM tools listener",
		"workspaceId", workspaceID, "port", port, "via", via, "action", "rejected")
	writeError(w, http.StatusForbidden, reservedAgentPortMessage(port))
	return true
}
