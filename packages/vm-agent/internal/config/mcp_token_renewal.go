package config

import "time"

// SAM MCP token renewal (server/workspace_mcp_token_renewal.go). After each successful
// node heartbeat the agent asks the control plane, per agent session, whether the
// session's SAM MCP token is close enough to its hard lifetime to renew
// (POST /api/workspaces/:id/mcp-token/renew), and installs a renewed token when the
// session is idle. The control plane says when to ask again; these bound the asking.
const (
	// DefaultMcpTokenRenewalTimeout bounds one renewal request.
	DefaultMcpTokenRenewalTimeout = 10 * time.Second
	// DefaultMcpTokenRenewalRetryDelay is the first wait after a transient failure;
	// it doubles per consecutive failure up to DefaultMcpTokenRenewalMaxRetryDelay.
	DefaultMcpTokenRenewalRetryDelay = time.Minute
	// DefaultMcpTokenRenewalMaxRetryDelay caps the wait after transient failures, and
	// the wait after an answer whose next-check hint is missing or out of range.
	DefaultMcpTokenRenewalMaxRetryDelay = time.Hour
	// DefaultMcpTokenRenewalSettlingWindow is how long after harness background work
	// settles the idle restart still waits, since a completion turn may follow.
	DefaultMcpTokenRenewalSettlingWindow = 5 * time.Minute
)
