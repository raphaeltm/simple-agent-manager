// Package config — environment helpers, validation, and factory functions.
package config

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/workspace/vm-agent/internal/auth"
)

// getEnv returns the value of an environment variable or a default.
func getEnv(key, defaultValue string) string {
	if value := os.Getenv(key); value != "" {
		return value
	}
	return defaultValue
}

// getEnvInt returns an integer environment variable or a default.
func getEnvInt(key string, defaultValue int) int {
	if value := os.Getenv(key); value != "" {
		i, err := strconv.Atoi(value)
		if err != nil {
			slog.Warn("config: could not parse env var", "key", key, "default", defaultValue)
			return defaultValue
		}
		return i
	}
	return defaultValue
}

// getBoundedPositiveEnvInt returns a positive integer environment variable in range or a default.
func getBoundedPositiveEnvInt(key string, defaultValue int, maxValue int) int {
	value := getEnvInt(key, defaultValue)
	if value < 1 {
		slog.Warn("config: env var must be positive", "key", key, "default", defaultValue)
		return defaultValue
	}
	if value > maxValue {
		slog.Warn("config: env var exceeds maximum", "key", key, "value", value, "max", maxValue, "default", defaultValue)
		return defaultValue
	}
	return value
}

// getEnvInt64 returns an int64 environment variable or a default.
func getEnvInt64(key string, defaultValue int64) int64 {
	if value := os.Getenv(key); value != "" {
		i, err := strconv.ParseInt(value, 10, 64)
		if err != nil {
			slog.Warn("config: could not parse env var", "key", key, "default", defaultValue)
			return defaultValue
		}
		return i
	}
	return defaultValue
}

// getEnvInt64Strict returns an int64 environment variable or a default. Unlike
// getEnvInt64, a present-but-malformed value is rejected so operators do not
// unknowingly run with a smaller safety cap than they configured.
func getEnvInt64Strict(key string, defaultValue int64) (int64, error) {
	value := os.Getenv(key)
	if value == "" {
		return defaultValue, nil
	}
	i, err := strconv.ParseInt(value, 10, 64)
	if err != nil {
		return 0, fmt.Errorf("%s must be a base-10 integer: %w", key, err)
	}
	return i, nil
}

// getEnvBool returns a boolean environment variable or a default.
func getEnvBool(key string, defaultValue bool) bool {
	if value := os.Getenv(key); value != "" {
		b, err := strconv.ParseBool(value)
		if err != nil {
			slog.Warn("config: could not parse env var", "key", key, "default", defaultValue)
			return defaultValue
		}
		return b
	}
	return defaultValue
}

// getEnvDuration returns a duration environment variable or a default.
func getEnvDuration(key string, defaultValue time.Duration) time.Duration {
	if value := os.Getenv(key); value != "" {
		d, err := time.ParseDuration(value)
		if err != nil {
			slog.Warn("config: could not parse env var", "key", key, "default", defaultValue)
			return defaultValue
		}
		return d
	}
	return defaultValue
}

// getEnvFloat returns a float64 environment variable or a default.
func getEnvFloat(key string, defaultValue float64) float64 {
	if value := os.Getenv(key); value != "" {
		f, err := strconv.ParseFloat(value, 64)
		if err != nil {
			slog.Warn("config: could not parse env var", "key", key, "default", defaultValue)
			return defaultValue
		}
		return f
	}
	return defaultValue
}

// getEnvStringSlice returns a slice from a comma-separated environment variable.
func getEnvStringSlice(key string, defaultValue []string) []string {
	if value := os.Getenv(key); value != "" {
		parts := strings.Split(value, ",")
		result := make([]string, 0, len(parts))
		for _, p := range parts {
			trimmed := strings.TrimSpace(p)
			if trimmed != "" {
				result = append(result, trimmed)
			}
		}
		if len(result) > 0 {
			return result
		}
	}
	return defaultValue
}

// ResolveStandaloneCloneFilter normalizes a STANDALONE_CLONE_FILTER value.
// "off", "none", and "false" (case-insensitive) disable partial cloning and
// return "" (full clone); any other non-blank value is passed to git verbatim
// as --filter=<value>. Note: through Load(), an unset or empty env var yields
// DefaultStandaloneCloneFilter (getEnv treats empty as unset), so the only
// env-var way to disable the filter is an explicit "off"/"none"/"false".
// Blank input to this function directly resolves to "" (no filter).
func ResolveStandaloneCloneFilter(raw string) string {
	trimmed := strings.TrimSpace(raw)
	switch strings.ToLower(trimmed) {
	case "", "off", "none", "false":
		return ""
	}
	return trimmed
}

// getEnvOrGenerate returns the value of an environment variable, or generates
// a cryptographically random hex password of the given byte length.
// If the operator sets a value shorter than 8 characters, a warning is logged.
func getEnvOrGenerate(key string, byteLen int) string {
	if value := os.Getenv(key); value != "" {
		if len(value) < 8 {
			slog.Warn("config: weak password detected — consider using at least 8 characters", "key", key)
		}
		return value
	}
	return GenerateRandomPassword(byteLen)
}

// GenerateRandomPassword returns a hex-encoded string of byteLen random bytes
// using crypto/rand. Panics on rand failure (should never happen on a healthy OS).
func GenerateRandomPassword(byteLen int) string {
	b := make([]byte, byteLen)
	if _, err := rand.Read(b); err != nil {
		panic("config: crypto/rand failed: " + err.Error())
	}
	return hex.EncodeToString(b)
}

// controlPlaneTransport is a package-shared *http.Transport used by every
// control-plane HTTP client the VM agent constructs. It is shared so that
// CloseIdleControlPlaneConnections() can flush pooled sockets that have been
// silently broken by network-disruptive provisioning steps (Docker install,
// Docker restart, firewall install). Without flushing, Go's default
// IdleConnTimeout of 90s would keep dead sockets in the pool and every new
// request would hang until the per-request Timeout fires, extending boot
// outages from seconds into multiple minutes.
//
// Values are tuned for a low-volume control-plane client that talks to a
// single host (api.<base-domain>): small pool, short idle timeout, strict
// sub-timeouts so a dead connection surfaces fast.
var controlPlaneTransport = &http.Transport{
	Proxy: http.ProxyFromEnvironment,
	DialContext: (&net.Dialer{
		Timeout:   5 * time.Second,
		KeepAlive: 30 * time.Second,
	}).DialContext,
	MaxIdleConns:          10,
	MaxIdleConnsPerHost:   2,
	IdleConnTimeout:       30 * time.Second,
	TLSHandshakeTimeout:   10 * time.Second,
	ResponseHeaderTimeout: DefaultControlPlaneResponseHeaderTimeout,
	ExpectContinueTimeout: 1 * time.Second,
	ForceAttemptHTTP2:     true,
}

// NewControlPlaneClient returns an *http.Client with an explicit timeout
// and the package-shared control-plane transport. If timeout is 0 or
// negative, a default of 30 seconds is used.
//
// All control-plane HTTP clients MUST be constructed via this function so
// that CloseIdleControlPlaneConnections can purge stale sockets from the
// shared pool.
func NewControlPlaneClient(timeout time.Duration) *http.Client {
	if timeout <= 0 {
		timeout = 30 * time.Second
	}
	return &http.Client{
		Timeout:   timeout,
		Transport: controlPlaneTransport,
	}
}

// snapshotArtifactTransports holds one control-plane transport clone per
// response-header timeout, so snapshot artifact uploads keep connection reuse.
var snapshotArtifactTransports sync.Map // time.Duration -> *http.Transport

// NewSnapshotArtifactUploadClient returns a client for session snapshot
// artifact uploads (presigned R2 PUTs and the Worker-proxied fallback). It
// differs from NewControlPlaneClient only in the response-header timeout: the
// shared control-plane transport allows 10s, which is right for small JSON
// callbacks and wrong for an object store that checksums the whole artifact
// before it answers. A non-positive responseHeaderTimeout uses
// DefaultSessionSnapshotUploadResponseHeaderTimeout.
func NewSnapshotArtifactUploadClient(timeout, responseHeaderTimeout time.Duration) *http.Client {
	if timeout <= 0 {
		timeout = 30 * time.Second
	}
	if responseHeaderTimeout <= 0 {
		responseHeaderTimeout = DefaultSessionSnapshotUploadResponseHeaderTimeout
	}
	transport, ok := snapshotArtifactTransports.Load(responseHeaderTimeout)
	if !ok {
		clone := controlPlaneTransport.Clone()
		clone.ResponseHeaderTimeout = responseHeaderTimeout
		transport, _ = snapshotArtifactTransports.LoadOrStore(responseHeaderTimeout, clone)
	}
	return &http.Client{Timeout: timeout, Transport: transport.(*http.Transport)}
}

// CloseIdleControlPlaneConnections purges idle sockets from the shared
// control-plane transport pool. Call this after steps that may invalidate
// conntrack or veth state (Docker install/restart, firewall install) so
// subsequent requests establish fresh TCP connections instead of hanging
// on broken pooled sockets.
func CloseIdleControlPlaneConnections() {
	controlPlaneTransport.CloseIdleConnections()
	snapshotArtifactTransports.Range(func(_, transport any) bool {
		transport.(*http.Transport).CloseIdleConnections()
		return true
	})
}

// Validate checks the loaded configuration for semantic correctness.
// It returns an error describing all validation failures found.
func (c *Config) Validate() error {
	var errs []error

	// Port range
	if c.Port < 1 || c.Port > 65535 {
		errs = append(errs, fmt.Errorf("VM_AGENT_PORT must be 1-65535, got %d", c.Port))
	}
	if err := c.Tunnel.validate(c.Port); err != nil {
		errs = append(errs, err)
	}

	// Control plane URL is required and must be valid
	if c.ControlPlaneURL == "" {
		errs = append(errs, fmt.Errorf("CONTROL_PLANE_URL is required"))
	} else if u, err := url.Parse(c.ControlPlaneURL); err != nil {
		errs = append(errs, fmt.Errorf("CONTROL_PLANE_URL is not a valid URL: %w", err))
	} else if u.Scheme != "http" && u.Scheme != "https" {
		errs = append(errs, fmt.Errorf("CONTROL_PLANE_URL must use http or https scheme, got %q", u.Scheme))
	} else if err := auth.ValidateIssuerURL(c.ControlPlaneURL); err != nil {
		errs = append(errs, fmt.Errorf("CONTROL_PLANE_URL: %w", err))
	}

	if c.JWKSEndpoint != "" {
		if err := auth.ValidateJWKSURL(c.JWKSEndpoint); err != nil {
			errs = append(errs, fmt.Errorf("JWKS_ENDPOINT: %w", err))
		}
	}

	if err := validateOpenCodeGoUsageURL(c.OpenCodeGoUsageURL); err != nil {
		errs = append(errs, fmt.Errorf("OPENCODE_GO_USAGE_URL: %w", err))
	}

	if c.ErrorReportEventLimit < 0 {
		errs = append(errs, fmt.Errorf(
			"ERROR_REPORT_EVENT_LIMIT must be non-negative, got %d",
			c.ErrorReportEventLimit,
		))
	}
	if c.ErrorReportResponseBytes <= 0 {
		errs = append(errs, fmt.Errorf(
			"ERROR_REPORT_RESPONSE_MAX_BYTES must be positive, got %d",
			c.ErrorReportResponseBytes,
		))
	}
	if c.ErrorReportStoredErrBytes <= 0 {
		errs = append(errs, fmt.Errorf(
			"ERROR_REPORT_STORED_ERROR_MAX_BYTES must be positive, got %d",
			c.ErrorReportStoredErrBytes,
		))
	}
	if c.ErrorReportCollectorJobs <= 0 {
		errs = append(errs, fmt.Errorf(
			"ERROR_REPORT_COLLECTOR_CONCURRENCY must be positive, got %d",
			c.ErrorReportCollectorJobs,
		))
	}
	if c.HeartbeatDockerStatsTimeout <= 0 {
		errs = append(errs, fmt.Errorf(
			"HEARTBEAT_DOCKER_STATS_TIMEOUT must be > 0, got %s",
			c.HeartbeatDockerStatsTimeout,
		))
	}
	if c.HeartbeatWorkspaceMetricsMaxContainers < 0 || c.HeartbeatWorkspaceMetricsMaxContainers > 128 {
		errs = append(errs, fmt.Errorf(
			"HEARTBEAT_WORKSPACE_METRICS_MAX_CONTAINERS must be 0-128, got %d",
			c.HeartbeatWorkspaceMetricsMaxContainers,
		))
	}
	if c.HeartbeatWorkspaceMetricsMaxOutputBytes < 1024 || c.HeartbeatWorkspaceMetricsMaxOutputBytes > 1048576 {
		errs = append(errs, fmt.Errorf(
			"HEARTBEAT_WORKSPACE_METRICS_MAX_OUTPUT_BYTES must be 1024-1048576, got %d",
			c.HeartbeatWorkspaceMetricsMaxOutputBytes,
		))
	}
	if c.ComposeOutputRetentionBytes < 1024 || c.ComposeOutputRetentionBytes > 1048576 {
		errs = append(errs, fmt.Errorf(
			"COMPOSE_OUTPUT_RETENTION_BYTES must be 1024-1048576, got %d",
			c.ComposeOutputRetentionBytes,
		))
	}
	if c.WorkspaceBuildQueueDepth < 1 || c.WorkspaceBuildQueueDepth > MaxWorkspaceBuildQueueDepth {
		errs = append(errs, fmt.Errorf(
			"WORKSPACE_BUILD_QUEUE_DEPTH must be 1-%d, got %d",
			MaxWorkspaceBuildQueueDepth,
			c.WorkspaceBuildQueueDepth,
		))
	}

	if c.JWTIssuer != "" {
		if err := auth.ValidateIssuerURL(c.JWTIssuer); err != nil {
			errs = append(errs, fmt.Errorf("JWT_ISSUER: %w", err))
		}
	}

	// TLS cert/key paths must exist when TLS is enabled
	if c.TLSEnabled {
		if _, err := os.Stat(c.TLSCertPath); err != nil {
			errs = append(errs, fmt.Errorf("TLS_CERT_PATH %q: %w", c.TLSCertPath, err))
		}
		if _, err := os.Stat(c.TLSKeyPath); err != nil {
			errs = append(errs, fmt.Errorf("TLS_KEY_PATH %q: %w", c.TLSKeyPath, err))
		}
	}

	requiredTimeouts := []struct {
		key   string
		value time.Duration
	}{
		{"GRACEFUL_SHUTDOWN_TIMEOUT", c.GracefulShutdownTimeout},
		{"BOOTSTRAP_TIMEOUT", c.BootstrapTimeout},
		{"BOOTSTRAP_MAX_WAIT", c.BootstrapMaxWait},
		{"SYSTEM_PROVISIONING_TIMEOUT", c.SystemProvisioningTimeout},
		{"CF_IP_FETCH_TIMEOUT", c.CFIPFetchTimeout},
		{"BOOT_LOG_HTTP_TIMEOUT", c.BootLogHTTPTimeout},
		{"HTTP_READ_TIMEOUT", c.HTTPReadTimeout},
		{"HTTP_WRITE_TIMEOUT", c.HTTPWriteTimeout},
		{"HTTP_IDLE_TIMEOUT", c.HTTPIdleTimeout},
		{"HTTP_CALLBACK_TIMEOUT", c.HTTPCallbackTimeout},
		{"MCP_SHORT_COMMAND_TIMEOUT", c.MCPShortCommandTimeout},
		{"MCP_DIFF_COMMAND_TIMEOUT", c.MCPDiffCommandTimeout},
		{"MCP_BUILD_PREPARE_TIMEOUT", c.MCPBuildPrepareTimeout},
		{"DEPLOY_PREFLIGHT_COMMAND_TIMEOUT", c.DeployPreflightCommandTimeout},
		{"LOG_STREAM_PING_WRITE_TIMEOUT", c.LogStreamPingWriteTimeout},
		{"DEVCONTAINER_CACHE_PUSH_TIMEOUT", c.DevcontainerCachePushTimeout},
		{"ACP_CREDENTIAL_SYNC_TIMEOUT", c.ACPCredentialSyncTimeout},
		{"ACP_RESTART_ATTEMPT_TIMEOUT", c.ACPRestartAttemptTimeout},
		{"ACP_ACTIVITY_REPORT_TIMEOUT", c.ACPActivityReportTimeout},
		{"ACP_USAGE_PROBE_TIMEOUT", c.ACPUsageProbeTimeout},
		{"ACP_HARNESS_ACTIVITY_REPORT_DEBOUNCE", c.ACPHarnessActivityReportDebounce},
		{"JWKS_FETCH_TIMEOUT", c.JWKSFetchTimeout},
		{EnvDefaultPSIPollIntervalSeconds, c.PSIPollInterval},
		{EnvDefaultContainerStatsIntervalSeconds, c.ContainerStatsInterval},
		{EnvDefaultEvictionDebounceSeconds, c.EvictionDebounceWindow},
		{EnvDefaultEvictionSnapshotTimeoutSeconds, c.EvictionSnapshotTimeout},
		{EnvDefaultEvictionDockerStopTimeoutSeconds, c.EvictionDockerStopTimeout},
		{EnvDefaultEvictionResolveTimeoutSeconds, c.EvictionResolveTimeout},
		{EnvDefaultEvictionCallbackRetryMaxSeconds, c.EvictionCallbackRetryMaxInterval},
	}
	for _, timeout := range requiredTimeouts {
		if timeout.value <= 0 {
			errs = append(errs, fmt.Errorf("%s must be > 0, got %s", timeout.key, timeout.value))
		}
	}
	errs = append(errs, c.SnapshotHelper.validate()...)
	if err := c.validateEvictionParkTimeout(); err != nil {
		errs = append(errs, err)
	}

	if c.ResourceEventBufferSize <= 0 {
		errs = append(errs, fmt.Errorf("%s must be > 0", EnvDefaultResourceEventBufferSize))
	}
	if !IsValidPSIThreshold(c.PSIMemorySomeWarningThreshold) {
		errs = append(errs, fmt.Errorf("%s must be a finite percentage in (0, 100], got %f", EnvDefaultPSIMemorySomeWarningThreshold, c.PSIMemorySomeWarningThreshold))
	}
	if !IsValidPSIThreshold(c.PSIMemorySomeCriticalThreshold) {
		errs = append(errs, fmt.Errorf("%s must be a finite percentage in (0, 100], got %f", EnvDefaultPSIMemorySomeCriticalThreshold, c.PSIMemorySomeCriticalThreshold))
	}
	if !IsValidPSIThreshold(c.PSIMemoryFullWarningThreshold) {
		errs = append(errs, fmt.Errorf("%s must be a finite percentage in (0, 100], got %f", EnvDefaultPSIMemoryFullWarningThreshold, c.PSIMemoryFullWarningThreshold))
	}
	if !IsValidPSIThreshold(c.PSIMemoryFullCriticalThreshold) {
		errs = append(errs, fmt.Errorf("%s must be a finite percentage in (0, 100], got %f", EnvDefaultPSIMemoryFullCriticalThreshold, c.PSIMemoryFullCriticalThreshold))
	}
	if c.PSIMemorySomeWarningThreshold > c.PSIMemorySomeCriticalThreshold {
		errs = append(errs, fmt.Errorf("%s must be <= %s", EnvDefaultPSIMemorySomeWarningThreshold, EnvDefaultPSIMemorySomeCriticalThreshold))
	}
	if c.PSIMemoryFullWarningThreshold > c.PSIMemoryFullCriticalThreshold {
		errs = append(errs, fmt.Errorf("%s must be <= %s", EnvDefaultPSIMemoryFullWarningThreshold, EnvDefaultPSIMemoryFullCriticalThreshold))
	}

	// Loaded configurations receive explicit defaults; reject invalid operator values.
	for name, value := range map[string]time.Duration{
		"GIT_TOKEN_TIMEOUT":         c.GitTokenTimeout,
		"GIT_TOKEN_ATTEMPT_TIMEOUT": c.GitTokenAttemptTimeout,
		"GIT_TOKEN_RETRY_DELAY":     c.GitTokenRetryDelay,
	} {
		if value <= 0 {
			errs = append(errs, fmt.Errorf("%s must be > 0", name))
		}
	}
	if c.GitTokenMaxAttempts < 1 || c.GitTokenMaxAttempts > MaxGitTokenAttempts {
		errs = append(errs, fmt.Errorf("GIT_TOKEN_MAX_ATTEMPTS must be between 1 and %d", MaxGitTokenAttempts))
	}

	if c.GitTokenAttemptTimeout > DefaultControlPlaneResponseHeaderTimeout {
		errs = append(errs, fmt.Errorf("GIT_TOKEN_ATTEMPT_TIMEOUT must be <= control-plane response-header timeout %s", DefaultControlPlaneResponseHeaderTimeout))
	}
	if c.GitTokenAttemptTimeout > c.GitTokenTimeout {
		errs = append(errs, fmt.Errorf("GIT_TOKEN_ATTEMPT_TIMEOUT must be <= GIT_TOKEN_TIMEOUT"))
	}
	if c.GitTokenRetryDelay >= c.GitTokenTimeout {
		errs = append(errs, fmt.Errorf("GIT_TOKEN_RETRY_DELAY must be < GIT_TOKEN_TIMEOUT"))
	}
	if !c.IsDeploymentMode() && c.GitCredentialTimeout <= c.GitTokenTimeout {
		errs = append(errs, fmt.Errorf("GIT_CREDENTIAL_TIMEOUT must be > GIT_TOKEN_TIMEOUT"))
	}

	// Workspace-specific validations (skip in deployment mode)
	if !c.IsDeploymentMode() {
		if c.GitCredentialTimeout <= 0 {
			errs = append(errs, fmt.Errorf("GIT_CREDENTIAL_TIMEOUT must be > 0, got %s", c.GitCredentialTimeout))
		}
		if c.SessionMaxCount < 1 {
			errs = append(errs, fmt.Errorf("SESSION_MAX_COUNT must be > 0, got %d", c.SessionMaxCount))
		}
		if c.DefaultRows < 1 {
			errs = append(errs, fmt.Errorf("DEFAULT_ROWS must be > 0, got %d", c.DefaultRows))
		}
		if c.DefaultCols < 1 {
			errs = append(errs, fmt.Errorf("DEFAULT_COLS must be > 0, got %d", c.DefaultCols))
		}

		// WebSocket buffer sizes
		if c.WSReadBufferSize < 1 {
			errs = append(errs, fmt.Errorf("WS_READ_BUFFER_SIZE must be > 0, got %d", c.WSReadBufferSize))
		}
		if c.WSWriteBufferSize < 1 {
			errs = append(errs, fmt.Errorf("WS_WRITE_BUFFER_SIZE must be > 0, got %d", c.WSWriteBufferSize))
		}
		if c.TerminalWSMaxMessageBytes < 1 {
			errs = append(errs, fmt.Errorf("TERMINAL_WS_MAX_MESSAGE_BYTES must be > 0, got %d", c.TerminalWSMaxMessageBytes))
		}
		if c.TerminalWSReadTimeout <= 0 {
			errs = append(errs, fmt.Errorf("TERMINAL_WS_READ_TIMEOUT must be > 0, got %s", c.TerminalWSReadTimeout))
		}
		if c.TerminalWSPingInterval <= 0 {
			errs = append(errs, fmt.Errorf("TERMINAL_WS_PING_INTERVAL must be > 0, got %s", c.TerminalWSPingInterval))
		}
		if c.TerminalWSPingInterval >= c.TerminalWSReadTimeout {
			errs = append(errs, fmt.Errorf("TERMINAL_WS_PING_INTERVAL must be less than TERMINAL_WS_READ_TIMEOUT, got %s >= %s", c.TerminalWSPingInterval, c.TerminalWSReadTimeout))
		}
		if c.TerminalWSMessageRate < 1 {
			errs = append(errs, fmt.Errorf("TERMINAL_WS_MESSAGE_RATE must be > 0, got %d", c.TerminalWSMessageRate))
		}
		if c.TerminalWSMessageBurst < 1 {
			errs = append(errs, fmt.Errorf("TERMINAL_WS_MESSAGE_BURST must be > 0, got %d", c.TerminalWSMessageBurst))
		}
		if c.TerminalSessionIDMaxLength < 1 {
			errs = append(errs, fmt.Errorf("TERMINAL_SESSION_ID_MAX_LENGTH must be > 0, got %d", c.TerminalSessionIDMaxLength))
		}
	}

	return errors.Join(errs...)
}

// validateOpenCodeGoUsageURL accepts the empty value (the built-in default
// applies) and otherwise requires an absolute http(s) URL. The probe sends the
// session's OpenCode API key as a bearer token, so plain http is only allowed
// for loopback hosts (local test doubles); any remote host must use https.
func validateOpenCodeGoUsageURL(raw string) error {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return fmt.Errorf("not a valid URL: %w", err)
	}
	if u.Host == "" {
		return fmt.Errorf("must be an absolute URL, got %q", trimmed)
	}
	switch u.Scheme {
	case "https":
		return nil
	case "http":
		if isLoopbackHost(u.Hostname()) {
			return nil
		}
		return fmt.Errorf("must use https for non-loopback host %q (the probe sends a bearer token)", u.Hostname())
	default:
		return fmt.Errorf("must use http or https scheme, got %q", u.Scheme)
	}
}

// isLoopbackHost reports whether host names the local machine: "localhost",
// "*.localhost", or a loopback IP literal.
func isLoopbackHost(host string) bool {
	lower := strings.ToLower(host)
	if lower == "localhost" || strings.HasSuffix(lower, ".localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}
