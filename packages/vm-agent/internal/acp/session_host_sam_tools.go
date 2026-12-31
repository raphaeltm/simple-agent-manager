package acp

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	neturl "net/url"
	"os"
	"slices"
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
// entry with a local address already (SamMcpEntryIsLocal). In an Instant chat the token stays outside
// the container and SAM delivers the internal address (SamMcpEntryIsInternalHost).
type SamToolsConfig struct {
	Enabled bool
	// AIRoute sends a devcontainer agent's calls to SAM's AI proxy, and its Codex sign-in renewal,
	// through the same listener (session_host_ai_route.go). Independent of Enabled: either one alone opens the listener.
	AIRoute   bool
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
	// MachineAIRoute, set on a person's own machine whose service offers it, asks the machine service
	// to carry a standalone agent's AI calls or Codex sign-in renewal on the chat's SAM tools listener
	// (session_host_ai_route_machine.go). Nil leaves standalone starts as they were.
	MachineAIRoute func(context.Context, samtools.MachineRouteRequest) (samtools.MachineRouteGrant, error)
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

// samToolsOpenAttempts bounds how often one start opens a listener. A container that restarted while
// the first listener was opening (same container, new first process and namespace) gets one more
// try in its new namespace, and so does an inspection that failed, because a busy machine can
// time one out. Each attempt is bounded by SamToolsConfig.InspectTimeout.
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
	// ai is the chat's route through this listener for its model calls or its Codex sign-in renewal,
	// nil when neither uses it.
	ai atomic.Pointer[aiRoute]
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
	agentURL := h.decideSamToolsProxy(ctx, containerID)
	h.samTools.agentURL.Store(agentURL)
	h.samTools.closeUnused(agentURL)
}

func (h *SessionHost) decideSamToolsProxy(ctx context.Context, containerID string) *string {
	// A trusted side outside this process already holds the token and listens at SAM's entry (a
	// person's own Linux machine or Mac). The agent is proxied as on a rented VM: it gets that address
	// with the stand-in (no SAM credential) and SAM_MCP_URL, and a renewal restarts nothing. This
	// process's own listener is then closed by closeUnused unless the chat's AI route uses it.
	aiRoute := h.samTools.ai.Load()
	if url, _, ok := h.samToolsLocalEntry(); ok {
		return &url
	}
	cfg := h.config.SamTools
	if !cfg.Enabled || containerID == "" {
		return nil
	}
	endpoint, _, ok := h.samToolsUpstream()
	if !ok {
		return nil // no SAM tools entry: nothing to proxy
	}
	var proxy *samtools.Proxy
	reason := samToolsFallbackEndpointNotHTTPS
	err := errors.New("the chat's SAM tools endpoint is not an https URL")
	if samtools.UsableEndpoint(endpoint) {
		// This start's AI route has just opened and confirmed the listener. Looking the container up
		// again could only fail a start whose listener works.
		if aiRoute != nil {
			url := aiRoute.proxy.URL()
			return &url
		}
		proxy, reason, err = h.openLocalListener(ctx, containerID)
	}
	if err == nil {
		url := proxy.URL()
		return &url
	}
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

// openLocalListener returns this chat's listener inside its devcontainer, opening it if needed. It
// serves whichever routes the chat uses: SAM tools, SAM's AI proxy, or both. On failure it names the
// one condition that stopped it; the caller decides what the agent start does then.
func (h *SessionHost) openLocalListener(ctx context.Context, containerID string) (*samtools.Proxy, string, error) {
	cfg := h.config.SamTools
	proxyCfg := cfg.Proxy
	proxyCfg.Logger = slog.With("workspace", h.config.WorkspaceID, "session", h.config.SessionID)
	proxyCfg.AI = h.aiUpstream
	proxyCfg.CodexRefresh = h.codexRefreshUpstream
	var reason string
	var err error
	for attempt := 1; attempt <= samToolsOpenAttempts; attempt++ {
		var proxy *samtools.Proxy
		proxy, err = h.samTools.ensure(ctx, cfg, proxyCfg, containerID, h.samToolsUpstream)
		if err == nil {
			return proxy, "", nil
		}
		reason = samToolsFallbackListenerFailed
		var fallback *samToolsFallbackError
		if errors.As(err, &fallback) {
			reason = fallback.reason
		}
		if reason != samToolsFallbackContainerChanged && reason != samToolsFallbackNamespaceUnresolved {
			break
		}
	}
	return nil, reason, err
}

func (s *samToolsState) ensure(ctx context.Context, cfg SamToolsConfig, proxyCfg samtools.Config, containerID string, upstream samtools.Upstream) (*samtools.Proxy, error) {
	if cfg.Inspector == nil || cfg.Proxy.Transport == nil || cfg.HostNamespaceID == "" {
		return nil, &samToolsFallbackError{reason: samToolsFallbackNotConfigured, err: errors.New("inspector, transport or own network namespace missing")}
	}
	if cfg.InspectTimeout > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, cfg.InspectTimeout)
		defer cancel()
	}
	ns, err := samtools.ResolveContainerNamespace(ctx, cfg.Inspector, containerID)
	if err != nil {
		return nil, &samToolsFallbackError{reason: samToolsFallbackNamespaceUnresolved, err: err}
	}
	if ns.ID == cfg.HostNamespaceID {
		return nil, &samToolsFallbackError{reason: samToolsFallbackHostNetwork, err: errors.New("the devcontainer uses the VM's own network")}
	}
	if cfg.SharedNamespaceID != nil {
		shared, err := cfg.SharedNamespaceID()
		if err != nil {
			return nil, &samToolsFallbackError{reason: samToolsFallbackNamespaceUnresolved, err: fmt.Errorf("the Docker daemon's network namespace: %w", err)}
		}
		if shared != "" && ns.ID == shared {
			return nil, &samToolsFallbackError{reason: samToolsFallbackHostNetwork, err: errors.New("the devcontainer uses the Docker daemon's own network, shared by the node's workspaces")}
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.proxy != nil && s.namespace == ns.ID {
		return s.proxy, nil
	}
	s.closeLocked()
	proxy, err := samtools.Open(proxyCfg, ns, upstream)
	if err != nil {
		if errors.Is(err, samtools.ErrNamespaceChanged) {
			return nil, &samToolsFallbackError{reason: samToolsFallbackContainerChanged, err: err}
		}
		return nil, &samToolsFallbackError{reason: samToolsFallbackListenerFailed, err: err}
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
		return nil, &samToolsFallbackError{reason: reason, err: err}
	}
	s.proxy, s.namespace = proxy, ns.ID
	proxyCfg.Logger.Info("SAM tools proxy listening inside the devcontainer", "port", proxy.Port())
	return proxy, nil
}

func (s *samToolsState) close() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.closeLocked()
	s.agentURL.Store(nil)
	s.ai.Store(nil)
}

// closeUnused closes a listener left from an earlier start when the agent about to start uses it for
// neither its AI route nor SAM tools (agentURL). It would keep serving inside the container although
// this process is not proxied; withheld must mean no SAM tools access at all.
func (s *samToolsState) closeUnused(agentURL *string) {
	if s.ai.Load() != nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.proxy != nil && (agentURL == nil || *agentURL != s.proxy.URL()) {
		s.closeLocked()
	}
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
	if !h.config.SamTools.Enabled {
		return "", "", false // the listener may be open for AI calls alone
	}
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
//
// An Instant chat's entry is local in the same sense (SamMcpEntryIsInternalHost): the trusted side
// is outside the container and adds the token there.
func SamMcpEntryIsLocal(entry McpServerEntry) bool {
	return SamMcpEntryLocalPort(entry) > 0 || SamMcpEntryIsInternalHost(entry)
}

// SamToolsInternalHost is the one exact host of an Instant (Cloudflare container) chat's SAM tools
// address, http://sam-tools.internal/s/<agentSessionId>/mcp. It resolves nowhere: the container's
// outbound interception hands calls to it to the container's Durable Object, outside the container,
// which checks the session and adds the real token. Not a pattern or a suffix. Keep in sync with
// SAM_TOOLS_INTERNAL_HOST in apps/api/src/services/sam-tools-internal-address.ts.
const SamToolsInternalHost = "sam-tools.internal"

// SamToolsLocalAddressSupported is the samToolsLocalAddress agent capability
// (server/agent_session_controls.go). The same constant gates acceptance of plain http to
// SamToolsInternalHost (here and in server/mcp_servers.go), so this agent accepts that address
// exactly when it advertises that it can. The control plane sends the address only to an agent
// that advertises it (apps/api/src/services/instant-sam-tools-local-address.ts), and only for an
// Instant chat. The agent does not check its own runtime: elsewhere nothing answers the name, and
// the entry would carry a stand-in, never a real token.
const SamToolsLocalAddressSupported = true

// IsSamToolsInternalURL reports that raw is a plain http URL whose host is exactly
// SamToolsInternalHost, with no port and no user information, on this agent's capability.
func IsSamToolsInternalURL(raw string) bool {
	if !SamToolsLocalAddressSupported {
		return false
	}
	u, err := neturl.Parse(strings.TrimSpace(raw))
	if err != nil || u.Scheme != "http" || u.User != nil || u.Port() != "" {
		return false
	}
	return u.Hostname() == SamToolsInternalHost && strings.HasPrefix(u.EscapedPath(), "/s/")
}

// SamMcpEntryIsInternalHost reports that SAM's entry is an Instant chat's internal SAM tools
// address with a stand-in in the token's place. The stand-in is stripped before the coding agent
// sees the entry, and is never sent for rotation: the real token never enters the container.
func SamMcpEntryIsInternalHost(entry McpServerEntry) bool {
	return strings.HasPrefix(strings.TrimSpace(entry.Token), SamToolsStandInPrefix) && IsSamToolsInternalURL(entry.URL)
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
// SamToolsLocalTokenEnvVar goes with it only for a listener outside this agent that checks it, so
// never for an Instant chat's internal address.
func (h *SessionHost) withSamToolsURLEnv(envVars []string) []string {
	envVars = removeEnvVar(envVars, SamToolsURLEnvVar)
	envVars = removeEnvVar(envVars, SamToolsLocalTokenEnvVar)
	if url := h.samTools.agentURL.Load(); url != nil && *url != "" {
		envVars = append(envVars, SamToolsURLEnvVar+"="+*url)
		if local, standIn, ok := h.samToolsLocalEntry(); ok && local == *url && !IsSamToolsInternalURL(local) {
			envVars = append(envVars, SamToolsLocalTokenEnvVar+"="+standIn)
		}
	}
	return envVars
}

// withLocalRoutesUnproxied keeps the agent's calls to its SAM addresses away from an HTTP proxy the
// repository or a person configured (HTTP_PROXY), which cannot reach them: loopback, when a rented VM's
// devcontainer agent has a local address to call (SAM tools or the AI route) or the start runs in a slot
// of an own Mac or Linux machine whose machine service offers the AI route, and the internal SAM tools
// name in an Instant chat, which only the container's own outbound interception answers. The exemptions
// the agent would have had are kept: this start's variables and, where it sets none, the container's (or,
// with no container, this process's, whose environment the agent inherits).
//
// The condition is "this start calls a loopback address SAM serves for it". On a rented VM the signal is
// the container (only that start has one). On an own machine it is the machine service offering the AI
// route (MachineAIRoute, set on the slots of a machine whose launcher carries it): they diverge when a chat
// is not granted a route (a plain own key), which then gets loopback exempted too; that is harmless, as a
// proxy cannot reach the slot's loopback (a Mac account's, or an own Linux slot container's namespace).
func (h *SessionHost) withLocalRoutesUnproxied(ctx context.Context, containerID string, envVars []string) []string {
	var hosts []string
	url := h.samTools.agentURL.Load()
	switch {
	case url != nil && IsSamToolsInternalURL(*url):
		hosts = []string{SamToolsInternalHost}
	case containerID != "" && (h.samTools.ai.Load() != nil || (url != nil && *url != "")),
		h.config.SamTools.MachineAIRoute != nil:
		hosts = []string{"127.0.0.1", "localhost"}
	default:
		return envVars
	}
	lists := []string{os.Getenv("NO_PROXY"), os.Getenv("no_proxy")}
	if containerID != "" {
		out, _, err := execInContainer(ctx, containerID, h.config.ContainerUser, "", "sh", "-c", `printf '%s\n%s\n' "$NO_PROXY" "$no_proxy"`)
		if err != nil {
			slog.Warn("Could not read the devcontainer's proxy exemptions; the agent keeps only this start's own",
				"workspace", h.config.WorkspaceID, "session", h.config.SessionID, "error", err)
		}
		upper, lower, _ := strings.Cut(strings.TrimRight(out, "\n"), "\n")
		lists = []string{upper, lower}
	}
	for _, entry := range envVars {
		switch name, value, _ := strings.Cut(entry, "="); name {
		case "NO_PROXY":
			lists[0] = value
		case "no_proxy":
			lists[1] = value
		}
	}
	var exempt []string
	for _, host := range strings.Split(strings.Join(append(lists, hosts...), ","), ",") {
		if host = strings.TrimSpace(host); host != "" && !slices.Contains(exempt, host) {
			exempt = append(exempt, host)
		}
	}
	// A configured "*" standing alone already exempts everything; it stays alone, as many clients read it
	// only then. A "*" among other entries is left as written: collapsing it would widen the exemption for
	// those clients.
	if strings.TrimSpace(lists[0]) == "*" || strings.TrimSpace(lists[1]) == "*" {
		exempt = []string{"*"}
	}
	value := strings.Join(exempt, ",")
	envVars = removeEnvVar(removeEnvVar(envVars, "NO_PROXY"), "no_proxy")
	return append(envVars, "NO_PROXY="+value, "no_proxy="+value)
}

// withSamToolsProxy points SAM's entry at url with no token, or leaves the entry out when url is
// empty (SAM tools withheld). An entry that already names a listener outside this process keeps its
// stand-in: that listener checks it, and SAM refuses it. An Instant chat's internal address checks
// none (the container it is called from decides), so there the coding agent gets no stand-in either.
func withSamToolsProxy(servers []McpServerEntry, url string) []McpServerEntry {
	names := ResolveMcpServerNames(servers)
	out := make([]McpServerEntry, 0, len(servers))
	for i, server := range servers {
		if names[i] == SamMcpServerName {
			if url == "" {
				continue
			}
			if !SamMcpEntryIsLocal(server) || SamMcpEntryIsInternalHost(server) {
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
