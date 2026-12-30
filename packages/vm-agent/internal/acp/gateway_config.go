package acp

import (
	"context"
	"github.com/workspace/vm-agent/internal/callbackretry"
	"net/http"
	"time"
)

// GatewayConfig holds configuration for the ACP gateway and SessionHost.
type GatewayConfig struct {
	// TaskManaged delegates task prompt liveness and the absolute ceiling to the control plane.
	TaskManaged bool
	// Now supplies wall-clock time for prompt epochs and lifecycle timestamps.
	// Nil uses time.Now. It is injectable so deadline and epoch tests do not
	// depend on wall-clock sleeps.
	Now func() time.Time
	// InitTimeoutMs is the fallback ACP initialization timeout in milliseconds.
	// Used when per-phase timeouts below are not set (0).
	InitTimeoutMs int
	// CodexRuntimeInstallTimeout bounds opted-in VM installation; zero uses the config default.
	CodexRuntimeInstallTimeout   time.Duration
	CodexRuntimeInstallKillGrace time.Duration
	// AgentCopies holds this VM's copies of installed agents; nil installs from the network.
	AgentCopies *AgentCopies
	// InitializeTimeoutMs is the timeout for the Initialize RPC in milliseconds.
	// When 0, falls back to InitTimeoutMs.
	InitializeTimeoutMs int
	// NewSessionTimeoutMs is the timeout for the NewSession RPC in milliseconds.
	// When 0, falls back to InitTimeoutMs.
	NewSessionTimeoutMs int
	// LoadSessionTimeoutMs is the timeout for the LoadSession RPC in milliseconds.
	// When 0, falls back to InitTimeoutMs.
	LoadSessionTimeoutMs int
	// MaxRestartAttempts is the maximum number of restart attempts on crash.
	MaxRestartAttempts int
	// ControlPlaneURL is the URL for fetching agent API keys.
	ControlPlaneURL string
	// ProjectID is the project that owns this workspace (used for activity reporting).
	ProjectID string
	// NodeID is the node running this workspace (used for activity reporting).
	NodeID string
	// WorkspaceID is the current workspace identifier.
	WorkspaceID string
	// SessionID is the agent session identifier (used for persistence).
	SessionID string
	// RuntimeIdentity identifies this vm-agent process for delivery fencing.
	RuntimeIdentity string
	// CallbackToken is the JWT for authenticating with the control plane.
	CallbackToken string
	// ContainerResolver returns the devcontainer's Docker container ID.
	ContainerResolver func() (string, error)
	// ContainerUser is the user to run as inside the container.
	ContainerUser string
	// ContainerWorkDir is the working directory inside the container.
	ContainerWorkDir string
	// ProcessLauncher starts ACP subprocesses. Nil uses Docker exec, preserving
	// the traditional VM/devcontainer path.
	ProcessLauncher ProcessLauncher
	// GitHubProject is true when the workspace's repository is on GitHub. The
	// agent's GH_TOKEN is then the exec_with_secrets placeholder.
	GitHubProject bool
	// BootLog is the reporter for sending structured logs to the control plane.
	// Agent errors (stderr, crashes) are reported here for observability.
	BootLog BootLogReporter
	// PreviousAcpSessionID is the ACP session ID from a previous connection.
	// When set, the SessionHost will attempt LoadSession instead of NewSession
	// to restore conversation context on reconnection.
	PreviousAcpSessionID string
	// PreviousAgentType is the agent type from the previous connection.
	// Used together with PreviousAcpSessionID to decide whether LoadSession
	// should be attempted (only if the same agent type is being reconnected).
	PreviousAgentType string
	// SessionManager persists ACP session IDs for reconnection.
	SessionManager SessionUpdater
	// TabStore persists ACP session IDs to the SQLite store.
	TabStore TabSessionUpdater
	// FileExecTimeout is the timeout for file read/write operations via docker exec.
	FileExecTimeout time.Duration
	// FileMaxSize is the maximum file size in bytes for read operations.
	FileMaxSize int
	// ErrorReporter sends structured error entries to CF Workers observability.
	// Agent errors (crashes, install failures, prompt failures) are reported here.
	ErrorReporter ErrorReporter
	// EventAppender appends events to the workspace event log (visible in UI).
	EventAppender EventAppender
	// PingInterval is the WebSocket ping interval. Zero uses DefaultPingInterval.
	PingInterval time.Duration
	// PongTimeout is the pong deadline after sending a ping. Zero uses DefaultPongTimeout.
	PongTimeout time.Duration
	// PromptTimeout bounds how long a prompt can run before force-stop fallback.
	PromptTimeout time.Duration
	// PromptCancelGracePeriod waits after cancel for the cancelled prompt to
	// settle before finishing it as cancelled and restarting the agent.
	PromptCancelGracePeriod time.Duration
	// SteerTimeout bounds one `_session/steering` request. Zero uses DefaultSteerTimeout.
	SteerTimeout time.Duration
	// PromptRetryMaxRetries bounds transient provider prompt retries after the initial attempt.
	PromptRetryMaxRetries int
	// PromptRetryInitialDelay is the first backoff before retrying a transient provider prompt error.
	PromptRetryInitialDelay time.Duration
	// PromptRetryMaxDelay caps exponential backoff for transient provider prompt retries.
	PromptRetryMaxDelay time.Duration
	// PromptRetrySleeper is injectable for tests. Nil uses time.Sleep with context cancellation.
	PromptRetrySleeper func(context.Context, time.Duration) error
	// ActivityRereportInterval refreshes prompt activity while a prompt is active.
	// Zero disables the periodic re-report loop.
	ActivityRereportInterval time.Duration
	// HarnessActivityReportDebounce coalesces high-frequency harness lifecycle
	// edges before making activity callbacks. Zero uses the package default.
	HarnessActivityReportDebounce time.Duration

	// Bounds on a single Claude harness lifecycle notification. Zero falls back
	// to the package defaults so existing constructions stay safe.
	ClaudeHarnessLifecycleMaxBytes   int
	ClaudeHarnessLifecycleMaxTasks   int
	ClaudeHarnessLifecycleMaxIDBytes int
	// TerminalActivityReportAttempts is the retry budget for terminal/error
	// activity reports. Zero uses the legacy cheap retry policy.
	TerminalActivityReportAttempts int
	// TerminalActivityReportBackoff is the delay between terminal/error retries.
	TerminalActivityReportBackoff time.Duration
	// ActivityReportTimeout bounds each activity callback request.
	ActivityReportTimeout time.Duration
	// AgentCredentialRetry bounds credential lookup; zero fields use config defaults.
	AgentCredentialRetry          callbackretry.Config
	AgentCredentialRequestTimeout time.Duration
	// UsageProbeTimeout bounds one post-turn provider usage probe (Codex rollout
	// read or OpenCode Go usage request). Zero selects the package default.
	UsageProbeTimeout time.Duration
	// OpenCodeGoUsageURL is the OpenCode Go usage endpoint probed after each
	// turn of an OpenCode session that uses the opencode-go provider. Empty
	// selects the package default.
	OpenCodeGoUsageURL string
	// CredentialSyncTimeout bounds auth-file sync-back during shutdown.
	CredentialSyncTimeout time.Duration

	// RestartAttemptTimeout bounds a single agent restart attempt performed by
	// the process monitor. Zero uses DefaultACPRestartAttemptTimeout.
	RestartAttemptTimeout time.Duration
	// RecoveryWatchdogTimeout bounds crash recovery after a prompt disconnect.
	// Zero uses DefaultRecoveryWatchdogTimeout.
	RecoveryWatchdogTimeout time.Duration
	// EvictionParkTimeout bounds how long a pending eviction may own an agent exit
	// before the host replays it as an ordinary crash. Zero uses DefaultEvictionParkTimeout.
	EvictionParkTimeout time.Duration
	// RestartDecayWindow resets restartCount after this quiet period. Zero uses
	// DefaultRestartDecayWindow.
	RestartDecayWindow time.Duration
	// TabLastPromptStore persists the last user prompt to SQLite for session discoverability.
	TabLastPromptStore TabLastPromptUpdater
	// SessionLastPromptManager persists the last user prompt in the in-memory session manager.
	SessionLastPromptManager SessionLastPromptUpdater
	// IdleSuspendTimeout is how long a session can be idle with no viewers before
	// being automatically suspended. Zero disables auto-suspend.
	IdleSuspendTimeout time.Duration
	// OnSuspend is called when auto-suspend triggers. The server uses this to
	// update the agent session status and remove the SessionHost from the map.
	OnSuspend func(workspaceID, sessionID string)
	// MessageReporter enqueues chat messages for batched delivery to the
	// control plane. When nil, message persistence is a no-op.
	MessageReporter MessageReporter
	// ToolLifecycleObserver records sanitized tool-call overlap windows for resource history.
	ToolLifecycleObserver ToolLifecycleObserver
	// OnPromptComplete is called after a prompt finishes (success or failure).
	// Used by task-driven workspaces to report completion back to the control plane.
	// When nil, no callback fires. The string arg is the stop reason (e.g. "end_turn", "error").
	OnPromptComplete            func(stopReason string, promptErr error)
	OnPromptCompleteWithContext func(string, error, PromptCompletionContext)
	// OnTurnStarted and OnTurnEnded are told synchronously when the agent starts and ends work on a
	// message, before the next one can start. completed is false for a turn that failed, was
	// cancelled or was cut off. SAM's own questions about a session (housekeeping) are not work.
	OnTurnStarted func()
	OnTurnEnded   func(completed bool)
	// SAMEnvFallback is this session's SAM env (KEY=value pairs), built per session
	// by the server. Session identity keys override /etc/sam/env; other keys only
	// fill gaps in it (mergeSAMEnvFallback).
	SAMEnvFallback []string
	// CredentialSyncer syncs updated file-based credentials (e.g. auth.json)
	// back to the control plane after a session ends. When nil, no sync occurs.
	CredentialSyncer CredentialSyncer
	// McpServers are MCP server configs to inject into ACP sessions.
	// When non-empty, these are converted to acpsdk.McpServer entries
	// and passed in NewSession/LoadSession requests.
	McpServers []McpServerEntry
	// SamTools configures the local SAM tools proxy (session_host_sam_tools.go).
	SamTools SamToolsConfig
	// ModelOverride, if non-empty, overrides the model fetched from user agent settings.
	// Set by the control plane when an agent profile specifies a model.
	SettingsResolved bool
	ModelOverride    string
	// PermissionModeOverride, if non-empty, overrides the permission mode fetched from
	// user agent settings. Set by the control plane when an agent profile specifies a permission mode.
	PermissionModeOverride string
	// EffortOverride, if non-empty, overrides the reasoning effort fetched from user agent settings.
	// Values are provider-neutral: "auto", "low", "medium", "high", "xhigh", "max".
	EffortOverride string
	// OpencodeProviderOverride, if non-empty, overrides the OpenCode inference provider.
	// Values: "opencode-zen", "opencode-go", "custom".
	OpencodeProviderOverride string
	// OpencodeBaseURLOverride, if non-empty, overrides the OpenCode base URL
	// (used for the "custom" provider).
	OpencodeBaseURLOverride string
	// HTTPClient is the HTTP client used for outbound control-plane calls
	// (credential fetches, settings fetches). Must have an explicit timeout.
	HTTPClient *http.Client
}

// Gateway is a thin per-WebSocket relay between a browser and a SessionHost.
// It reads messages from the WebSocket and routes them to the SessionHost.
// It does NOT own the agent process — that responsibility belongs to SessionHost.
//
// When the WebSocket closes, the Gateway detaches from the SessionHost but
// does NOT stop the agent. The agent continues running until explicitly stopped.
