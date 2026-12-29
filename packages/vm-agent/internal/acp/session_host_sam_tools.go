package acp

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	neturl "net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/workspace/vm-agent/internal/samtools"
)

// SamToolsConfig turns on the local SAM tools proxy (internal/samtools) for agents started in a
// devcontainer. The coding agent then gets http://127.0.0.1:<port>/mcp with no token, and the
// proxy, which runs in this process, adds the chat's token to every request.
//
// Standalone agents open no listener of their own: there the coding agent runs as this process's
// user. On a person's own machine, Linux or Mac, the machine service opens it and delivers SAM's
// entry with a local address already (SamMcpEntryIsLocal); Instant is a later slice of the rollout
// (idea 01MAXAHEFM7GTP8V7VBYKQZ26A).
type SamToolsConfig struct {
	Enabled   bool
	Proxy     samtools.Config
	Inspector samtools.ContainerInspector
	// InspectTimeout bounds one open attempt's container checks (finding the namespace, then
	// confirming it after the listener opened), together; a start makes at most
	// samToolsOpenAttempts attempts. Zero means no bound beyond the start's own.
	InspectTimeout time.Duration
	// HostNamespaceID is this process's own network namespace (samtools.NamespaceID of
	// /proc/self/ns/net). A container that shares it (host networking) gets no listener: one there
	// would sit on the VM's own loopback, reachable by every host process. Empty means it could not
	// be read, and every start falls back.
	HostNamespaceID string
	// SharedNamespaceID names a network namespace that containers of every workspace on the node
	// can join: on a node whose workspaces run on the Docker user's daemon, that daemon's own
	// namespace (RootlessKit's), which a host-networked devcontainer shares instead of the VM's. A
	// listener there would be reachable from every other host-networked container on the node, so
	// such a container falls back like one on the VM's network. It is a function because the
	// namespace changes when the daemon restarts. Nil, or "", means the node has none; an error
	// means it could not be read, and the start is withheld: the container might share it.
	SharedNamespaceID func() (string, error)
}

// Reasons a start fell back to the direct SAM tools configuration. Each names one condition, so
// the stored warnings can be counted per cause (rule 74).
const (
	samToolsFallbackNamespaceUnresolved = "container_namespace_unresolved"
	samToolsFallbackListenerFailed      = "listener_failed"
	samToolsFallbackContainerChanged    = "container_changed_during_open"
	samToolsFallbackNotConfigured       = "proxy_not_configured"
	samToolsFallbackHostNetwork         = "container_shares_host_network"
	samToolsFallbackEndpointNotHTTPS    = "endpoint_not_https"
)

// samToolsWithheld lists the failures that withhold SAM tools instead of falling back to the direct
// configuration: code running inside the container can cause each of them, so falling back there
// would hand the token to exactly what the proxy keeps it from.
//   - listener_failed: take every free port or remove the loopback address.
//   - container_namespace_unresolved: stop the container (kill its PID 1) as the start inspects it.
//   - container_changed_during_open: restart the container between inspection and confirmation.
//
// The remaining reasons fall back for now, because only the node operator or the repository's own
// devcontainer configuration can cause them: host networking (container_shares_host_network), a
// non-https control plane URL (endpoint_not_https) and a VM agent built or configured without the
// proxy's prerequisites (proxy_not_configured).
var samToolsWithheld = map[string]bool{
	samToolsFallbackListenerFailed:      true,
	samToolsFallbackNamespaceUnresolved: true,
	samToolsFallbackContainerChanged:    true,
}

// samToolsOpenAttempts bounds how often one start opens a listener: a container that restarted while
// the first listener was opening (same container, new first process and namespace) gets one more
// try in its new namespace before the start goes ahead without SAM tools. A container replaced
// under a new ID is not retried: the start's container ID no longer exists.
const samToolsOpenAttempts = 2

// SamToolsURLEnvVar names the local SAM tools address in the agent's environment, set only when the
// agent process is proxied. Shell commands use it for the SAM endpoints an MCP client does not
// cover, such as redeeming a webhook claim (POST $SAM_MCP_URL/webhook-claims/<id>); the proxy adds
// the credential. Not a secret: the address carries none.
const SamToolsURLEnvVar = "SAM_MCP_URL"

// SamToolsLocalTokenEnvVar names, beside SAM_MCP_URL, the value a listener outside this agent asks
// its callers for: the chat's stand-in, which an own Mac's listener checks
// (internal/machine/sam_tools_caller.go). Shell commands send it as their bearer value
// (Authorization: Bearer $SAM_MCP_LOCAL_TOKEN). Set only for such a listener. Not a SAM credential:
// SAM refuses it.
const SamToolsLocalTokenEnvVar = "SAM_MCP_LOCAL_TOKEN"

type samToolsFallbackError struct {
	reason string
	err    error
}

func (e *samToolsFallbackError) Error() string { return e.reason + ": " + e.err.Error() }
func (e *samToolsFallbackError) Unwrap() error { return e.err }

// samToolsState is one SessionHost's listener. The listener outlives agent restarts while the
// container keeps its network namespace; it is replaced when the namespace changes and closed when
// the host stops.
type samToolsState struct {
	mu        sync.Mutex
	proxy     *samtools.Proxy
	namespace string
	// port mirrors proxy's port without taking mu, which is held across a container inspection.
	// The relay guard reads it while holding the server-wide session-host lock.
	port atomic.Int32
	// agentURL is what the current (or last started) agent process was configured with for SAM
	// tools: a local address, an empty string when SAM tools were withheld (no entry at all), or nil
	// for the direct configuration, token included. Lock-free: startup paths read it while h.mu is
	// held elsewhere.
	agentURL atomic.Pointer[string]
}

// prepareSamToolsProxy runs before every agent process start and decides how the process about to
// start gets SAM tools: through a live listener, withheld (a failure code inside the container can
// cause, see samToolsWithheld), or, for every other failure, the direct configuration every chat
// had before the proxy. Each non-proxied outcome is reported with one reason. Falling back is
// temporary: making it fail closed is tracked by
// tasks/backlog/2026-12-28-sam-tools-proxy-fail-closed.md (rule 42).
//
// agentURL is stored once, when the decision is made, so a token renewal never sees a half-prepared
// start as "not proxied" and restarts the new process for nothing.
func (h *SessionHost) prepareSamToolsProxy(ctx context.Context, containerID string) {
	h.samTools.agentURL.Store(h.decideSamToolsProxy(ctx, containerID))
}

func (h *SessionHost) decideSamToolsProxy(ctx context.Context, containerID string) *string {
	// A trusted side outside this process already holds the token and listens at SAM's entry (a
	// person's own Linux machine or Mac). The agent is proxied as on a rented VM: it gets that address
	// with the stand-in (no SAM credential) and SAM_MCP_URL, and a renewal restarts nothing.
	if url, _, ok := h.samToolsLocalEntry(); ok {
		h.samTools.dropListener()
		return &url
	}
	cfg := h.config.SamTools
	if !cfg.Enabled || containerID == "" {
		return nil
	}
	if _, _, ok := h.samToolsUpstream(); !ok {
		return nil // no SAM tools entry: nothing to proxy
	}
	proxyCfg := cfg.Proxy
	proxyCfg.Logger = slog.With("workspace", h.config.WorkspaceID, "session", h.config.SessionID)
	var reason string
	var err error
	for attempt := 1; attempt <= samToolsOpenAttempts; attempt++ {
		var url string
		url, err = h.samTools.ensure(ctx, cfg, proxyCfg, containerID, h.samToolsUpstream)
		if err == nil {
			return &url
		}
		reason = samToolsFallbackListenerFailed
		var fallback *samToolsFallbackError
		if errors.As(err, &fallback) {
			reason = fallback.reason
		}
		if reason != samToolsFallbackContainerChanged {
			break
		}
	}
	// A listener left from an earlier start would keep serving inside the container although this
	// process is not proxied; withheld must mean no SAM tools access at all.
	h.samTools.dropListener()
	if samToolsWithheld[reason] {
		slog.Error("SAM tools proxy could not be opened safely; agent starts without SAM tools",
			"workspace", h.config.WorkspaceID, "session", h.config.SessionID, "reason", reason, "error", err)
		h.reportLifecycle("warn", "SAM tools proxy could not be opened safely; agent started without SAM tools", map[string]interface{}{
			"sessionId": h.config.SessionID,
			"reason":    reason,
			"runtime":   "devcontainer",
			"outcome":   "withheld",
			"detail":    truncateString(err.Error(), diagnosticErrorMaxBytes),
		})
		withheld := ""
		return &withheld
	}
	slog.Error("SAM tools proxy unavailable; agent starts with the direct SAM tools configuration",
		"workspace", h.config.WorkspaceID, "session", h.config.SessionID, "reason", reason, "error", err)
	h.reportLifecycle("warn", "SAM tools proxy unavailable; agent started with direct SAM tools configuration", map[string]interface{}{
		"sessionId": h.config.SessionID,
		"reason":    reason,
		"runtime":   "devcontainer",
		"outcome":   "direct",
		"detail":    truncateString(err.Error(), diagnosticErrorMaxBytes),
	})
	return nil
}

func (s *samToolsState) ensure(ctx context.Context, cfg SamToolsConfig, proxyCfg samtools.Config, containerID string, upstream samtools.Upstream) (string, error) {
	if cfg.Inspector == nil || cfg.Proxy.Transport == nil || cfg.HostNamespaceID == "" {
		return "", &samToolsFallbackError{reason: samToolsFallbackNotConfigured, err: errors.New("inspector, transport or own network namespace missing")}
	}
	if cfg.InspectTimeout > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, cfg.InspectTimeout)
		defer cancel()
	}
	if endpoint, _, _ := upstream(); !samtools.UsableEndpoint(endpoint) {
		return "", &samToolsFallbackError{reason: samToolsFallbackEndpointNotHTTPS, err: errors.New("the chat's SAM tools endpoint is not an https URL")}
	}
	ns, err := samtools.ResolveContainerNamespace(ctx, cfg.Inspector, containerID)
	if err != nil {
		return "", &samToolsFallbackError{reason: samToolsFallbackNamespaceUnresolved, err: err}
	}
	if ns.ID == cfg.HostNamespaceID {
		return "", &samToolsFallbackError{reason: samToolsFallbackHostNetwork, err: errors.New("the devcontainer uses the VM's own network")}
	}
	if cfg.SharedNamespaceID != nil {
		shared, err := cfg.SharedNamespaceID()
		if err != nil {
			return "", &samToolsFallbackError{reason: samToolsFallbackNamespaceUnresolved, err: fmt.Errorf("the Docker daemon's network namespace: %w", err)}
		}
		if shared != "" && ns.ID == shared {
			return "", &samToolsFallbackError{reason: samToolsFallbackHostNetwork, err: errors.New("the devcontainer uses the Docker daemon's own network, shared by the node's workspaces")}
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.proxy != nil && s.namespace == ns.ID {
		return s.proxy.URL(), nil
	}
	s.closeLocked()
	proxy, err := samtools.Open(proxyCfg, ns, upstream)
	if err != nil {
		if errors.Is(err, samtools.ErrNamespaceChanged) {
			return "", &samToolsFallbackError{reason: samToolsFallbackContainerChanged, err: err}
		}
		return "", &samToolsFallbackError{reason: samToolsFallbackListenerFailed, err: err}
	}
	// The listener serves from here on, so the relay guard must know its port before Confirm runs.
	s.port.Store(int32(proxy.Port()))
	if err := ns.Confirm(ctx, cfg.Inspector, containerID); err != nil {
		_ = proxy.Close()
		s.port.Store(0)
		reason := samToolsFallbackNamespaceUnresolved // the check itself failed, e.g. an inspect timeout
		if errors.Is(err, samtools.ErrContainerChanged) {
			reason = samToolsFallbackContainerChanged
		}
		return "", &samToolsFallbackError{reason: reason, err: err}
	}
	s.proxy, s.namespace = proxy, ns.ID
	proxyCfg.Logger.Info("SAM tools proxy listening inside the devcontainer", "port", proxy.Port())
	return proxy.URL(), nil
}

func (s *samToolsState) close() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.closeLocked()
	s.agentURL.Store(nil)
}

// dropListener closes the listener without touching agentURL, which the caller is about to set.
func (s *samToolsState) dropListener() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.closeLocked()
}

func (s *samToolsState) closeLocked() {
	if s.proxy != nil {
		_ = s.proxy.Close()
	}
	s.proxy, s.namespace = nil, ""
	s.port.Store(0)
}

// samToolsUpstream returns the chat's SAM tools endpoint and token as delivered now, so a renewed
// or rotated token (SetMcpServers) is used from the next request on.
func (h *SessionHost) samToolsUpstream() (string, string, bool) {
	servers := h.mcpServers()
	names := ResolveMcpServerNames(servers)
	for i, server := range servers {
		if names[i] == SamMcpServerName && server.Token != "" {
			return server.URL, server.Token, true
		}
	}
	return "", "", false
}

// samToolsLocalEntry returns SAM's entry's address and stand-in when it is a local one
// (SamMcpEntryIsLocal).
func (h *SessionHost) samToolsLocalEntry() (url, standIn string, ok bool) {
	servers := h.mcpServers()
	for i, name := range ResolveMcpServerNames(servers) {
		if name == SamMcpServerName && SamMcpEntryIsLocal(servers[i]) {
			return strings.TrimSpace(servers[i].URL), strings.TrimSpace(servers[i].Token), true
		}
	}
	return "", "", false
}

// SamToolsStandInPrefix marks the stand-in a trusted side outside this agent delivers in place of
// the chat's real SAM MCP token (internal/machine/sam_tools.go).
const SamToolsStandInPrefix = "sam-slot-stand-in."

// SamMcpEntryIsLocal reports that SAM's entry points at a SAM tools listener of a trusted side
// outside this agent: on a person's own Linux machine or Mac the machine service keeps the chat's token,
// holds the listener inside the slot's network, rotates the token after a restart, and gives this
// agent a stand-in in the token's place (internal/machine/sam_tools.go). SAM refuses the stand-in,
// so this agent must not try to rotate it. The coding agent presents it to the listener, which on a
// Mac refuses a caller without the chat's own stand-in (internal/machine/sam_tools_caller.go). The stand-in is the
// deciding part: a control plane on a loopback address (local development) delivers a real token,
// which still goes to the agent directly.
func SamMcpEntryIsLocal(entry McpServerEntry) bool {
	return SamMcpEntryLocalPort(entry) > 0
}

// SamMcpEntryLocalPort is the port of the local listener SAM's entry names (SamMcpEntryIsLocal), or 0.
func SamMcpEntryLocalPort(entry McpServerEntry) int {
	if !strings.HasPrefix(strings.TrimSpace(entry.Token), SamToolsStandInPrefix) {
		return 0
	}
	u, err := neturl.Parse(strings.TrimSpace(entry.URL))
	if err != nil || u.Scheme != "http" {
		return 0
	}
	if host := u.Hostname(); host != "127.0.0.1" && host != "localhost" {
		return 0
	}
	port, err := strconv.Atoi(u.Port())
	if err != nil || port <= 0 || port > 65535 {
		return 0
	}
	return port
}

// agentMcpServers is the MCP server list as the coding agent sees it: the delivered list, with
// SAM's own entry pointed at the local proxy and stripped of its token when the agent process is
// proxied by this process, or left as delivered when it already names a listener outside it. Every agent-facing consumer (ACP session requests, Codex and Vibe config files) reads
// this, never mcpServers() directly.
func (h *SessionHost) agentMcpServers() []McpServerEntry {
	servers := h.mcpServers()
	url := h.samTools.agentURL.Load()
	if url == nil {
		return servers
	}
	return withSamToolsProxy(servers, *url)
}

// withSamToolsURLEnv sets SamToolsURLEnvVar in an agent's environment when its process is proxied,
// and removes any inherited value otherwise, so the variable never names an address that is not live.
// SamToolsLocalTokenEnvVar goes with it only for a listener outside this agent.
func (h *SessionHost) withSamToolsURLEnv(envVars []string) []string {
	envVars = removeEnvVar(envVars, SamToolsURLEnvVar)
	envVars = removeEnvVar(envVars, SamToolsLocalTokenEnvVar)
	if url := h.samTools.agentURL.Load(); url != nil && *url != "" {
		envVars = append(envVars, SamToolsURLEnvVar+"="+*url)
		if local, standIn, ok := h.samToolsLocalEntry(); ok && local == *url {
			envVars = append(envVars, SamToolsLocalTokenEnvVar+"="+standIn)
		}
	}
	return envVars
}

// withSamToolsProxy points SAM's entry at url with no token, or leaves the entry out when url is
// empty (SAM tools withheld). An entry that already names a listener outside this process keeps its
// stand-in: that listener checks it, and SAM refuses it.
func withSamToolsProxy(servers []McpServerEntry, url string) []McpServerEntry {
	names := ResolveMcpServerNames(servers)
	out := make([]McpServerEntry, 0, len(servers))
	for i, server := range servers {
		if names[i] == SamMcpServerName {
			if url == "" {
				continue
			}
			if !SamMcpEntryIsLocal(server) {
				server.URL = url
				server.Token = ""
			}
		}
		out = append(out, server)
	}
	return out
}

// AgentUsesSamToolsProxy reports whether this host's current agent process holds no SAM tools
// token: it was configured against the local proxy, or SAM tools were withheld. Either way a renewed
// token needs no restart. A process started on the direct fallback reports false.
func (h *SessionHost) AgentUsesSamToolsProxy() bool {
	return h.samTools.agentURL.Load() != nil
}

// SamToolsProxyPort is the port of this host's SAM tools listener inside its container, or 0.
// Paths that relay traffic into a workspace refuse it (server/proxy_guard.go).
// Lock-free: the caller holds the server-wide session-host lock, and an agent start can hold
// samTools.mu for a whole container inspection.
func (h *SessionHost) SamToolsProxyPort() int {
	return int(h.samTools.port.Load())
}
