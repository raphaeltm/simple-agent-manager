package config

import "time"

const (
	// DefaultGracefulShutdownTimeout bounds HTTP server shutdown after SIGTERM.
	// Override via GRACEFUL_SHUTDOWN_TIMEOUT.
	DefaultGracefulShutdownTimeout = 30 * time.Second
	// DefaultSelfRestartDelay is how long an approved self-restart waits after answering the
	// control plane before signalling itself, so the 202 response is delivered first.
	DefaultSelfRestartDelay = 2 * time.Second

	// DefaultSystemProvisioningTimeout bounds workspace host provisioning before
	// bootstrap. Override via SYSTEM_PROVISIONING_TIMEOUT.
	DefaultSystemProvisioningTimeout = 15 * time.Minute

	// DefaultCFIPFetchTimeout bounds Cloudflare IP range fetches during
	// provisioning firewall setup. Override via CF_IP_FETCH_TIMEOUT.
	DefaultCFIPFetchTimeout = 10 * time.Second

	// DefaultBootLogHTTPTimeout bounds boot-log callbacks to the control plane.
	// Override via BOOT_LOG_HTTP_TIMEOUT.
	DefaultBootLogHTTPTimeout = 10 * time.Second

	// DefaultMCPShortCommandTimeout bounds short MCP workspace command probes.
	// Override via MCP_SHORT_COMMAND_TIMEOUT.
	DefaultMCPShortCommandTimeout = 10 * time.Second

	// DefaultMCPDiffCommandTimeout bounds MCP diff-summary command probes.
	// Override via MCP_DIFF_COMMAND_TIMEOUT.
	DefaultMCPDiffCommandTimeout = 30 * time.Second

	// DefaultMCPBuildPrepareTimeout bounds MCP build/publish preparation probes.
	// Override via MCP_BUILD_PREPARE_TIMEOUT.
	DefaultMCPBuildPrepareTimeout = 30 * time.Second

	// DefaultACPCredentialSyncTimeout bounds ACP auth-file sync-back during shutdown.
	// Override via ACP_CREDENTIAL_SYNC_TIMEOUT.
	DefaultACPCredentialSyncTimeout = 10 * time.Second

	// DefaultACPRestartAttemptTimeout bounds ONE agent restart attempt driven by
	// the process monitor (container exec for auth-file writes, then the ACP
	// handshake). The monitor holds h.mu for the whole attempt, so an
	// unbounded attempt on a wedged container runtime would also block Stop().
	// Derived downward from the host lifecycle context, never upward into it —
	// see .claude/rules/71-request-context-must-not-outlive-its-request.md.
	// Override via ACP_RESTART_ATTEMPT_TIMEOUT.
	DefaultACPRestartAttemptTimeout = 5 * time.Minute

	// DefaultACPActivityReportTimeout preserves the per-attempt activity callback
	// timeout used before it became configurable. Override via
	// ACP_ACTIVITY_REPORT_TIMEOUT.
	DefaultACPActivityReportTimeout = 10 * time.Second

	// DefaultACPUsageProbeTimeout bounds one post-turn provider usage probe (Codex
	// rollout read or OpenCode Go usage request). Derived downward from the host
	// lifecycle context. Override via ACP_USAGE_PROBE_TIMEOUT.
	DefaultACPUsageProbeTimeout = 10 * time.Second

	// DefaultDevcontainerCacheDownloadTimeout bounds fetching a stored devcontainer image.
	// The largest one (4 GiB) takes about 86 s at 50 MB/s; past this the workspace builds
	// without the cache. Override via DEVCONTAINER_CACHE_DOWNLOAD_TIMEOUT.
	DefaultDevcontainerCacheDownloadTimeout = 3 * time.Minute

	// DefaultDevcontainerCacheDir is where the devcontainer cache unpacks and writes archives.
	DefaultDevcontainerCacheDir = "/var/lib/vm-agent/devcontainer-cache"

	// DefaultDevcontainerCacheMinFreeBytes is the disk space the devcontainer cache leaves
	// free. Override via DEVCONTAINER_CACHE_MIN_FREE_BYTES.
	DefaultDevcontainerCacheMinFreeBytes = 2 << 30

	// DefaultDevcontainerCachePushTimeout bounds exporting and storing a devcontainer image
	// in the background.
	// Override via DEVCONTAINER_CACHE_PUSH_TIMEOUT.
	DefaultDevcontainerCachePushTimeout = 10 * time.Minute

	// DefaultDeployPreflightCommandTimeout bounds deployment preflight diagnostics.
	// Override via DEPLOY_PREFLIGHT_COMMAND_TIMEOUT.
	DefaultDeployPreflightCommandTimeout = 15 * time.Second

	// DefaultJWKSFetchTimeout bounds VM-agent startup JWKS fetches.
	// Override via JWKS_FETCH_TIMEOUT.
	DefaultJWKSFetchTimeout = 10 * time.Second

	// DefaultLogStreamPingWriteTimeout bounds log-stream WebSocket ping writes.
	// Override via LOG_STREAM_PING_WRITE_TIMEOUT.
	DefaultLogStreamPingWriteTimeout = 10 * time.Second

	// DefaultWorkspaceReadyCallbackTimeout preserves the workspace-ready retry
	// request timeout used before it was threaded through Config.
	DefaultWorkspaceReadyCallbackTimeout = 30 * time.Second
)
