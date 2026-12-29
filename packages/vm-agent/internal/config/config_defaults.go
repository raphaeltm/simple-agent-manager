// Package config provides configuration loading for the VM Agent.
package config

import (
	"time"
)

// DefaultAdditionalFeatures is the default JSON for --additional-features on devcontainer up.
// Installs Node.js which is required by ACP adapters. The ACP adapter itself is installed
// on-demand via docker exec when the user activates an agent (see acp/gateway.go ensureAgentInstalled).
//
// IMPORTANT: These features are ONLY injected when the repo does NOT have its own
// .devcontainer config. Repos with existing devcontainer configs likely have Node.js
// and other deps set up, and injecting features like nvm can conflict with existing
// ENV vars (e.g. NPM_CONFIG_PREFIX). See hasDevcontainerConfig() in bootstrap.go.
const DefaultAdditionalFeatures = `{"ghcr.io/devcontainers/features/node:1":{"version":"22"}}`

// TaskMode constants for discriminating task vs conversation mode.
const (
	TaskModeTask         = "task"
	TaskModeConversation = "conversation"
)

// DefaultDevcontainerImage is the default container image used when a repo has no devcontainer config.
// Uses the Node 22 devcontainer image so lightweight workspaces have a compatible Node.js runtime
// without a slow apt-get install step. Override via DEFAULT_DEVCONTAINER_IMAGE env var.
const DefaultDevcontainerImage = "mcr.microsoft.com/devcontainers/typescript-node:22-bookworm"

// DefaultDevcontainerConfigPath is where the VM agent writes the default devcontainer.json
// when a repo has no devcontainer config. Override via DEFAULT_DEVCONTAINER_CONFIG_PATH env var.
// Bootstrap suffixes it with the workspace ID (default-devcontainer-<id>.json) so
// concurrent setups on one node never read each other's config.
const DefaultDevcontainerConfigPath = "/etc/sam/default-devcontainer.json"

const (
	// DefaultCodexRuntimeInstallTimeout bounds an opted-in runtime download/install.
	DefaultCodexRuntimeInstallTimeout   = 5 * time.Minute
	DefaultCodexRuntimeInstallKillGrace = 5 * time.Second

	// A rented VM keeps installed coding agents here for its next containers (acp.AgentCopies).
	// Override via AGENT_COPY_DIR, AGENT_COPY_PREPARE_TIMEOUT, AGENT_COPY_INSTALL_TIMEOUT
	// and AGENT_COPY_MIN_FREE_BYTES.
	DefaultAgentCopyDir            = "/var/lib/vm-agent/agent-copies"
	DefaultAgentCopyPrepareTimeout = 10 * time.Minute
	// DefaultAgentCopyInstallTimeout bounds one copy into a container, after which the network
	// install runs. It is for a stuck copy: a slow one on a busy VM still beats the network install.
	DefaultAgentCopyInstallTimeout = 2 * time.Minute
	// DefaultAgentCopyMinFreeBytes is the free disk space needed before preparing a copy. One needs
	// about 1.7 GB at its peak and 0.7 GB afterwards.
	DefaultAgentCopyMinFreeBytes int64 = 5 << 30

	// DefaultGitHubCLIInstallTimeout bounds one background GitHub CLI install. Override via
	// GH_CLI_INSTALL_TIMEOUT.
	DefaultGitHubCLIInstallTimeout = 5 * time.Minute

	// DefaultACPRecoveryWatchdogTimeout bounds crash recovery after an ACP
	// disconnect. Override via DEFAULT_RECOVERY_WATCHDOG_TIMEOUT.
	DefaultACPRecoveryWatchdogTimeout = 2 * time.Minute

	// DefaultACPEvictionParkTimeout bounds how long an eviction may own an agent exit
	// before the session host falls back to ordinary crash handling. It must exceed the
	// post-stop window an eviction legitimately holds (docker stop, the final capture
	// bounded by EVICTION_FINAL_SNAPSHOT_TIMEOUT_SECONDS, recording). Override via
	// EVICTION_PARK_TIMEOUT.
	DefaultACPEvictionParkTimeout = 15 * time.Minute

	// DefaultACPRestartDecayWindow is the quiet period after which restartCount
	// resets. Override via DEFAULT_RESTART_DECAY_WINDOW.
	DefaultACPRestartDecayWindow = 5 * time.Minute

	// DefaultACPActivityRereportInterval refreshes prompt activity while a
	// prompt is in flight. Override via ACTIVITY_REREPORT_INTERVAL.
	DefaultACPActivityRereportInterval = 60 * time.Second

	// DefaultACPHarnessActivityReportDebounce coalesces high-frequency harness
	// lifecycle edges before reporting durable activity. Override via
	// ACP_HARNESS_ACTIVITY_REPORT_DEBOUNCE.
	DefaultACPHarnessActivityReportDebounce = 750 * time.Millisecond

	// DefaultClaudeHarnessLifecycleMaxBytes bounds a single `_claude/sdkMessage`
	// extension notification. Override via CLAUDE_HARNESS_LIFECYCLE_MAX_BYTES.
	DefaultClaudeHarnessLifecycleMaxBytes = 64 * 1024

	// DefaultClaudeHarnessLifecycleMaxTasks bounds how many background tasks a
	// single harness snapshot may track. Override via
	// CLAUDE_HARNESS_LIFECYCLE_MAX_TASKS.
	DefaultClaudeHarnessLifecycleMaxTasks = 256

	// DefaultClaudeHarnessLifecycleMaxIDBytes bounds session/task identifier
	// length inside a lifecycle notification. Override via
	// CLAUDE_HARNESS_LIFECYCLE_MAX_ID_BYTES.
	DefaultClaudeHarnessLifecycleMaxIDBytes = 256

	// DefaultACPTerminalActivityReportAttempts is the retry budget for
	// terminal/error activity reports. Override via ACTIVITY_TERMINAL_REPORT_ATTEMPTS.
	DefaultACPTerminalActivityReportAttempts = 5

	// DefaultACPTerminalActivityReportBackoff is the delay between terminal
	// activity report retries. Override via ACTIVITY_TERMINAL_REPORT_BACKOFF.
	DefaultACPTerminalActivityReportBackoff = time.Second

	// DefaultACPCheckpointPreemptGrace bounds graceful ACP cancel/close before
	// checkpoint rollover force-stops the harness.
	DefaultACPCheckpointPreemptGrace = 30 * time.Second

	// DefaultACPCheckpointPreemptMaxGrace caps caller-requested graceful waits.
	DefaultACPCheckpointPreemptMaxGrace = 2 * time.Minute

	// DefaultACPCheckpointRolloverTimeout bounds the full strict restart/resume.
	DefaultACPCheckpointRolloverTimeout = 2 * time.Minute

	// DefaultGitCredentialTimeout bounds credential-helper calls back to the
	// local VM agent. Override via GIT_CREDENTIAL_TIMEOUT.
	DefaultGitCredentialTimeout              = 30 * time.Second
	DefaultGitTokenTimeout                   = 25 * time.Second
	DefaultControlPlaneResponseHeaderTimeout = 10 * time.Second
	DefaultGitTokenAttemptTimeout            = DefaultControlPlaneResponseHeaderTimeout
	DefaultGitTokenMaxAttempts               = 3
	MaxGitTokenAttempts                      = 10
	DefaultGitTokenRetryDelay                = 500 * time.Millisecond

	// DefaultStandaloneCloneFilter is the git partial-clone filter for workspace
	// clones. Standalone (container) workspaces always use it; VM workspaces use
	// it for the Git hosts where it is faster (gitrepo.CloneFilterSpeedsUp).
	// Blobless clones
	// skip all history blobs that are not in the checked-out tree, keeping clone
	// time proportional to the working tree instead of the full pack. That is
	// critical for standalone clones, which run synchronously inside the control
	// plane's create-workspace request deadline. Override via
	// STANDALONE_CLONE_FILTER; set to "off" (or "none"/"false") to force a full
	// clone.
	DefaultStandaloneCloneFilter = "blob:none"

	// DefaultSessionSnapshotOperationTimeout is the VM-agent deadline for one
	// asynchronous snapshot checkpoint. Override via
	// SESSION_SNAPSHOT_OPERATION_TIMEOUT.
	DefaultSessionSnapshotOperationTimeout = 15 * time.Minute
	// Required HOME gets this extra window after its first consistency failure. The original
	// operation deadline still wins. The interval avoids spinning on a partial JSONL record.
	DefaultSessionSnapshotHomeRetryTimeout  = 30 * time.Second
	DefaultSessionSnapshotHomeRetryInterval = 250 * time.Millisecond

	// DefaultSessionSnapshotProgressReportInterval throttles control-plane
	// progress callbacks while a data-scaled snapshot operation is still making
	// progress. Override via SESSION_SNAPSHOT_PROGRESS_REPORT_INTERVAL.
	DefaultSessionSnapshotProgressReportInterval = 15 * time.Second

	// DefaultSessionSnapshotProgressReportTimeout bounds each best-effort
	// control-plane progress callback. Override via
	// SESSION_SNAPSHOT_PROGRESS_REPORT_TIMEOUT.
	DefaultSessionSnapshotProgressReportTimeout = 5 * time.Second

	// DefaultSessionSnapshotUploadResponseHeaderTimeout bounds the wait for
	// response headers after a snapshot artifact PUT has sent its last byte.
	// R2 verifies x-amz-checksum-sha256 over the whole object before it answers,
	// so a large HOME artifact legitimately takes longer than the 10s
	// control-plane default; two production sleeps lost their files to it on
	// 2026-12-09. The upload sends progress heartbeats while it waits, so this
	// does not race the control plane's 2-minute no-progress watchdog.
	// Override via SESSION_SNAPSHOT_UPLOAD_RESPONSE_HEADER_TIMEOUT.
	DefaultSessionSnapshotUploadResponseHeaderTimeout = 2 * time.Minute
)

const (
	// DefaultDeployArtifactDialTimeout bounds TCP connection establishment for
	// artifact downloads without imposing a total body-read deadline. Override
	// via DEPLOY_ARTIFACT_DIAL_TIMEOUT.
	DefaultDeployArtifactDialTimeout = 30 * time.Second

	// DefaultDeployArtifactTLSHandshakeTimeout bounds TLS handshakes for
	// artifact downloads. Override via DEPLOY_ARTIFACT_TLS_HANDSHAKE_TIMEOUT.
	DefaultDeployArtifactTLSHandshakeTimeout = 15 * time.Second

	// DefaultDeployArtifactResponseHeaderTimeout bounds waiting for the first
	// response headers. Override via DEPLOY_ARTIFACT_RESPONSE_HEADER_TIMEOUT.
	DefaultDeployArtifactResponseHeaderTimeout = 60 * time.Second

	// DefaultDeployArtifactIdleTimeout bounds lack of body-read progress. Slow
	// transfers that keep yielding bytes are allowed to continue. Override via
	// DEPLOY_ARTIFACT_IDLE_TIMEOUT.
	DefaultDeployArtifactIdleTimeout = 2 * time.Minute

	// DefaultDeployApplyIdleTimeout bounds deployment apply goroutines only when
	// no progress events have been emitted. Override via DEPLOY_APPLY_IDLE_TIMEOUT.
	DefaultDeployApplyIdleTimeout = 15 * time.Minute

	// DefaultComposeOutputRetentionBytes caps how much compose output is retained
	// for an apply's error message. A long pull can emit megabytes of progress
	// lines; only the tail is diagnostically useful, and the whole thing would
	// otherwise be embedded in an error string and a DB column. The liveness signal
	// keeps firing past the cap, so a chatty pull is never killed as stalled merely
	// because its output stopped being recorded.
	DefaultComposeOutputRetentionBytes int64 = 64 * 1024

	// DefaultDeployBuildPublishTimeout bounds host build + push + release publish
	// work. Override via DEPLOY_BUILD_PUBLISH_TIMEOUT.
	DefaultDeployBuildPublishTimeout = 20 * time.Minute
	// DEFAULT_BUILD_CONTEXT_MAX_ACTIVE_PER_WORKSPACE bounds source spool use.
	// Override via BUILD_CONTEXT_MAX_ACTIVE_PER_WORKSPACE; excess probes fail fast.
	DEFAULT_BUILD_CONTEXT_MAX_ACTIVE_PER_WORKSPACE = 1
	DefaultBuildContextCallbackMaxAttempts         = 3
	DefaultBuildContextCallbackRetryDelay          = 5 * time.Second
	// DefaultDeployPublishHeartbeatInterval proves liveness during silent Docker operations.
	DefaultDeployPublishHeartbeatInterval = time.Minute
	DefaultHTTPCallbackTimeout            = 30 * time.Second

	// DefaultWorkspaceBuildQueueDepth preserves the historical single devcontainer
	// build slot per VM while allowing operators to tune the per-node queue depth.
	// Only setups that build a devcontainer image take a slot; lightweight setups
	// skip it (see provisionBuildsDevcontainer). Override via WORKSPACE_BUILD_QUEUE_DEPTH.
	DefaultWorkspaceBuildQueueDepth = 1

	// MaxWorkspaceBuildQueueDepth bounds the per-node devcontainer build semaphore
	// so direct env usage cannot allocate an unbounded channel.
	MaxWorkspaceBuildQueueDepth = 16

	// DefaultDeployTeardownTimeout bounds per-environment deployment teardown.
	// Override via DEPLOY_TEARDOWN_TIMEOUT.
	DefaultDeployTeardownTimeout = 2 * time.Minute

	// DefaultDeployAppIngressPort is the loopback port a tunnel-ingress deployment node's Caddy
	// serves its app routes on (cloud-init's DEFAULT_DEPLOY_APP_INGRESS_PORT).
	DefaultDeployAppIngressPort = 8446
)

// Node role constants.
const (
	RoleWorkspace  = "workspace"
	RoleDeployment = "deployment"
	RoleStandalone = "standalone"
)

// DeployAppIngressTunnel is the DEPLOY_APP_INGRESS value for app ingress through the tunnel.
const DeployAppIngressTunnel = "tunnel"

// DefaultGitCredentialHelperPath is the standalone git credential helper in the container image.
const DefaultGitCredentialHelperPath = "/usr/local/bin/git-credential-sam"
