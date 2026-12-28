package server

import (
	"log/slog"
	"net/http"

	"github.com/workspace/vm-agent/internal/acp"
	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/machine"
	"github.com/workspace/vm-agent/internal/samtools"
)

// samToolsConfig turns the local SAM tools proxy on for devcontainer agents. A standalone agent
// (Instant, a person's machine) shares its user with the coding agent, and each of those runtimes
// gets the proxy in its own slice (idea 01MAXAHEFM7GTP8V7VBYKQZ26A). On a person's own Linux machine
// the machine service already holds SAM tools; a slot with a network of its own also gets the local
// AI route (OwnNetwork), opened on this process's loopback.
//
// HostNamespaceID is this agent's own network namespace, so a devcontainer that shares the VM's
// network is recognised and refused the proxy: a listener there would be reachable from the host.
// If it cannot be read it stays empty: SAM tools fall back to the direct configuration, and an agent
// that needs the local AI route does not start.
func samToolsConfig(cfg *config.Config) acp.SamToolsConfig {
	hostNamespace, err := samtools.NamespaceID(ownNetworkNamespacePath)
	if err != nil && (cfg.SamToolsProxyEnabled || cfg.SamAIProxyLocalEnabled) && !cfg.IsStandaloneMode() {
		slog.Warn("Local SAM routes off: own network namespace unreadable", "error", err)
	}
	return acp.SamToolsConfig{
		Enabled: cfg.SamToolsProxyEnabled && !cfg.IsStandaloneMode(),
		// Standalone agents without a network of their own get no listener; acp records such starts.
		AIRoute:    cfg.SamAIProxyLocalEnabled,
		OwnNetwork: cfg.IsStandaloneMode() && machine.SlotHasOwnNetwork(),
		Proxy: samtools.Config{
			Transport:         config.NewSamToolsProxyTransport(cfg.SamToolsProxyResponseHeaderTimeout, cfg.SamToolsProxyMaxIdleConnsPerHost),
			ReadHeaderTimeout: cfg.SamToolsProxyReadHeaderTimeout,
			IdleTimeout:       cfg.SamToolsProxyIdleTimeout,
		},
		Inspector:       samtools.DockerInspector(acp.DefaultDockerExecutable),
		InspectTimeout:  cfg.SamToolsProxyInspectTimeout,
		HostNamespaceID: hostNamespace,
	}
}

const ownNetworkNamespacePath = "/proc/self/ns/net"

// isSamToolsProxyPort reports whether port is the SAM tools listener of any chat in the workspace,
// opened by this agent (rented VMs) or by the machine service (own Linux machines).
// That listener takes no credential (whatever reaches it acts as the chat), so no path that relays
// traffic into a workspace may reach it, whatever address it targets. Refused by identity: the
// port is random, so no range check could cover it.
func (s *Server) isSamToolsProxyPort(workspaceID string, port int) bool {
	if port <= 0 {
		return false
	}
	prefix := workspaceID + ":"
	s.sessionHostMu.Lock()
	for key, host := range s.sessionHosts {
		if len(key) > len(prefix) && key[:len(prefix)] == prefix && host != nil && host.SamToolsProxyPort() == port {
			s.sessionHostMu.Unlock()
			return true
		}
	}
	s.sessionHostMu.Unlock()
	// On a person's own Linux machine the machine service holds the listener, and SAM's entry names
	// it (a stand-in at a local address): every chat's entry is refused by its port, whether or not
	// the chat's agent is running. Persisted entries count too: after this agent restarts, the
	// machine service reopens the listeners before any chat is used again.
	for _, servers := range s.workspaceSessionMcpServers(workspaceID) {
		for i, name := range acp.ResolveMcpServerNames(servers) {
			if name == acp.SamMcpServerName && acp.SamMcpEntryLocalPort(servers[i]) == port {
				return true
			}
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
