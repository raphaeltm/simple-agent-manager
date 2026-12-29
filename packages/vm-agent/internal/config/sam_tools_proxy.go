package config

import (
	"net"
	"net/http"
	"time"
)

// Local SAM tools proxy (internal/samtools, acp/session_host_sam_tools.go). An agent started in a
// devcontainer calls a listener inside its own container for SAM tools; this agent adds the chat's
// token and forwards to the control plane.
const (
	// DefaultSamToolsProxyEnabled: SAM_TOOLS_PROXY_ENABLED=false gives every new agent start the
	// direct configuration, token included, as before the proxy.
	DefaultSamToolsProxyEnabled = true
	// DefaultSamAIProxyLocalEnabled: SAM_AI_PROXY_LOCAL_ENABLED=false gives every new agent start in
	// SAM AI proxy mode the workspace credential as its AI key, as before the local route, and
	// records each such start. The same goes for own sign-ins that use the route. Temporary, for rolling back the route alone; removing it is tracked by
	// tasks/backlog/2026-12-28-remove-ai-proxy-local-switch.md.
	DefaultSamAIProxyLocalEnabled = true
	// DefaultSamToolsProxyResponseHeaderTimeout bounds the wait for the control plane's response
	// headers. SAM tool calls that wait on work (exec_with_secrets, subtask waits) answer within the
	// Worker's own request limit, well under this.
	DefaultSamToolsProxyResponseHeaderTimeout = 10 * time.Minute
	// DefaultSamToolsProxyReadHeaderTimeout bounds how long a local client may take to send headers.
	DefaultSamToolsProxyReadHeaderTimeout = 30 * time.Second
	// DefaultSamToolsProxyMaxIdleConnsPerHost keeps warm TLS connections to the control plane for
	// several chats calling tools at once on one node.
	DefaultSamToolsProxyMaxIdleConnsPerHost = 16
	// DefaultSamToolsProxyInspectTimeout (SAM_TOOLS_PROXY_INSPECT_TIMEOUT) bounds finding a
	// devcontainer's network namespace and confirming it after the listener opened (two
	// `docker inspect` calls), before an agent start.
	DefaultSamToolsProxyInspectTimeout = 15 * time.Second
	// DefaultSamToolsProxyIdleTimeout (SAM_TOOLS_PROXY_IDLE_TIMEOUT) closes a local keep-alive
	// connection that has sent no new request for this long. It never ends a request in flight.
	DefaultSamToolsProxyIdleTimeout = 2 * time.Minute
	// DefaultSlotAIRouteTimeout (SAM_SLOT_AI_ROUTE_TIMEOUT) bounds asking the machine service for a
	// chat's local AI route at an agent start on a person's own machine (samtools.RequestMachineRoute).
	DefaultSlotAIRouteTimeout = 10 * time.Second
)

// EnvSlotAIRoute is set to "1" by the machine service when it carries the chats' AI calls and Codex
// sign-in renewal on their SAM tools listeners (internal/machine/sam_tools_ai.go). A standalone
// agent without it (Instant, a machine service that does not offer the route) starts as before.
const EnvSlotAIRoute = "SAM_SLOT_AI_ROUTE"

// NewSamToolsProxyTransport returns the transport every SAM tools proxy on this agent shares. It is
// separate from the control-plane callback transport, whose 10-second response-header timeout suits
// small callbacks, not tool calls.
func NewSamToolsProxyTransport(responseHeaderTimeout time.Duration, maxIdleConnsPerHost int) *http.Transport {
	if responseHeaderTimeout <= 0 {
		responseHeaderTimeout = DefaultSamToolsProxyResponseHeaderTimeout
	}
	if maxIdleConnsPerHost <= 0 {
		maxIdleConnsPerHost = DefaultSamToolsProxyMaxIdleConnsPerHost
	}
	return &http.Transport{
		Proxy: http.ProxyFromEnvironment,
		DialContext: (&net.Dialer{
			Timeout:   5 * time.Second,
			KeepAlive: 30 * time.Second,
		}).DialContext,
		MaxIdleConns:          maxIdleConnsPerHost,
		MaxIdleConnsPerHost:   maxIdleConnsPerHost,
		IdleConnTimeout:       90 * time.Second,
		TLSHandshakeTimeout:   10 * time.Second,
		ResponseHeaderTimeout: responseHeaderTimeout,
		ExpectContinueTimeout: time.Second,
		ForceAttemptHTTP2:     true,
		// Ping an idle HTTP/2 connection before reusing it, so a connection the network dropped
		// silently fails fast instead of holding a tool call until TCP keepalive notices.
		HTTP2: &http.HTTP2Config{SendPingTimeout: 30 * time.Second, PingTimeout: 15 * time.Second},
	}
}
