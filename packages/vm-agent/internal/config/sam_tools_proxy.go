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
	// DefaultSamToolsProxyResponseHeaderTimeout bounds the wait for the control plane's response
	// headers. SAM tool calls that wait on work (exec_with_secrets, subtask waits) answer within the
	// Worker's own request limit, well under this.
	DefaultSamToolsProxyResponseHeaderTimeout = 10 * time.Minute
	// DefaultSamToolsProxyReadHeaderTimeout bounds how long a local client may take to send headers.
	DefaultSamToolsProxyReadHeaderTimeout = 30 * time.Second
	// DefaultSamToolsProxyMaxIdleConnsPerHost keeps warm TLS connections to the control plane for
	// several chats calling tools at once on one node.
	DefaultSamToolsProxyMaxIdleConnsPerHost = 16
	// DefaultSamToolsProxyInspectTimeout bounds each `docker inspect` that finds a devcontainer's
	// network namespace before an agent start.
	DefaultSamToolsProxyInspectTimeout = 15 * time.Second
)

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
	}
}
