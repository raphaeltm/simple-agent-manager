package acp

import (
	"context"
	"errors"
	"log/slog"
	"sync"
	"sync/atomic"
	"time"

	"github.com/workspace/vm-agent/internal/samtools"
)

// SamToolsConfig turns on the local SAM tools proxy (internal/samtools) for agents started in a
// devcontainer. The coding agent then gets http://127.0.0.1:<port>/mcp with no token, and the
// proxy, which runs in this process, adds the chat's token to every request.
//
// Standalone agents (Instant, a person's machine) are not proxied yet: there the coding agent runs
// as this process's user, and each of those runtimes is its own slice of the rollout (idea
// 01MAXAHEFM7GTP8V7VBYKQZ26A).
type SamToolsConfig struct {
	Enabled   bool
	Proxy     samtools.Config
	Inspector samtools.ContainerInspector
	// InspectTimeout bounds each container inspection; zero means no bound beyond the start's own.
	InspectTimeout time.Duration
}

// Reasons a start fell back to the direct SAM tools configuration. Each names one condition, so
// the stored warnings can be counted per cause (rule 74).
const (
	samToolsFallbackNamespaceUnresolved = "container_namespace_unresolved"
	samToolsFallbackListenerFailed      = "listener_failed"
	samToolsFallbackContainerChanged    = "container_changed_during_open"
	samToolsFallbackNotConfigured       = "proxy_not_configured"
)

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
	// agentURL is the local address the current (or last started) agent process was configured with.
	// nil means that process got the direct configuration, token included. Lock-free: startup paths
	// read it while h.mu is held elsewhere.
	agentURL atomic.Pointer[string]
}

// prepareSamToolsProxy runs before every agent process start. It leaves agentURL set only if the
// process about to start will be configured against a live listener. When the listener cannot be
// opened, the start falls back to the direct configuration, as every chat had before the proxy,
// and records why: a chat without SAM tools is broken. Making this fail closed is tracked by
// tasks/backlog/2026-12-28-sam-tools-proxy-fail-closed.md (rule 42).
func (h *SessionHost) prepareSamToolsProxy(ctx context.Context, containerID string) {
	h.samTools.agentURL.Store(nil)
	cfg := h.config.SamTools
	if !cfg.Enabled || containerID == "" {
		return
	}
	if _, _, ok := h.samToolsUpstream(); !ok {
		return // no SAM tools entry: nothing to proxy
	}
	url, err := h.samTools.ensure(ctx, cfg, containerID, h.samToolsUpstream)
	if err != nil {
		reason := samToolsFallbackListenerFailed
		var fallback *samToolsFallbackError
		if errors.As(err, &fallback) {
			reason = fallback.reason
		}
		slog.Error("SAM tools proxy unavailable; agent starts with the direct SAM tools configuration",
			"workspace", h.config.WorkspaceID, "session", h.config.SessionID, "reason", reason, "error", err)
		h.reportLifecycle("warn", "SAM tools proxy unavailable; agent started with direct SAM tools configuration", map[string]interface{}{
			"sessionId": h.config.SessionID,
			"reason":    reason,
			"runtime":   "devcontainer",
			"detail":    truncateString(err.Error(), diagnosticErrorMaxBytes),
		})
		return
	}
	h.samTools.agentURL.Store(&url)
}

func (s *samToolsState) ensure(ctx context.Context, cfg SamToolsConfig, containerID string, upstream samtools.Upstream) (string, error) {
	if cfg.Inspector == nil || cfg.Proxy.Transport == nil {
		return "", &samToolsFallbackError{reason: samToolsFallbackNotConfigured, err: errors.New("inspector or transport missing")}
	}
	if cfg.InspectTimeout > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, cfg.InspectTimeout)
		defer cancel()
	}
	ns, err := samtools.ResolveContainerNamespace(ctx, cfg.Inspector, containerID)
	if err != nil {
		return "", &samToolsFallbackError{reason: samToolsFallbackNamespaceUnresolved, err: err}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.proxy != nil && s.namespace == ns.ID {
		return s.proxy.URL(), nil
	}
	s.closeLocked()
	proxy, err := samtools.Open(cfg.Proxy, ns.Path, upstream)
	if err != nil {
		return "", &samToolsFallbackError{reason: samToolsFallbackListenerFailed, err: err}
	}
	if err := ns.Confirm(ctx, cfg.Inspector, containerID); err != nil {
		_ = proxy.Close()
		return "", &samToolsFallbackError{reason: samToolsFallbackContainerChanged, err: err}
	}
	s.proxy, s.namespace = proxy, ns.ID
	slog.Info("SAM tools proxy listening inside the devcontainer", "port", proxy.Port())
	return proxy.URL(), nil
}

func (s *samToolsState) close() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.closeLocked()
	s.agentURL.Store(nil)
}

func (s *samToolsState) closeLocked() {
	if s.proxy != nil {
		_ = s.proxy.Close()
	}
	s.proxy, s.namespace = nil, ""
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

// agentMcpServers is the MCP server list as the coding agent sees it: the delivered list, with
// SAM's own entry pointed at the local proxy and stripped of its token when the agent process is
// proxied. Every agent-facing consumer (ACP session requests, Codex and Vibe config files) reads
// this, never mcpServers() directly.
func (h *SessionHost) agentMcpServers() []McpServerEntry {
	servers := h.mcpServers()
	url := h.samTools.agentURL.Load()
	if url == nil {
		return servers
	}
	return withSamToolsProxy(servers, *url)
}

func withSamToolsProxy(servers []McpServerEntry, url string) []McpServerEntry {
	names := ResolveMcpServerNames(servers)
	out := append([]McpServerEntry(nil), servers...)
	for i := range out {
		if names[i] == SamMcpServerName {
			out[i].URL = url
			out[i].Token = ""
		}
	}
	return out
}

// AgentUsesSamToolsProxy reports whether this host's current agent process was configured against
// the local SAM tools proxy. Such a process holds no SAM tools token, so a renewed token needs no
// restart. A process started on the direct fallback reports false.
func (h *SessionHost) AgentUsesSamToolsProxy() bool {
	return h.samTools.agentURL.Load() != nil
}

// SamToolsProxyPort is the port of this host's SAM tools listener inside its container, or 0.
// Paths that relay traffic into a workspace refuse it (server/proxy_guard.go).
func (h *SessionHost) SamToolsProxyPort() int {
	h.samTools.mu.Lock()
	defer h.samTools.mu.Unlock()
	if h.samTools.proxy == nil {
		return 0
	}
	return h.samTools.proxy.Port()
}
