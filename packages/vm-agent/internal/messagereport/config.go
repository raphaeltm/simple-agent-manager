// Package messagereport persists ACP chat messages to the control plane
// via a transactional outbox backed by SQLite.
//
// All methods on *Reporter are nil-safe: a nil receiver is a no-op.
// This mirrors the errorreport.Reporter pattern.
package messagereport

import (
	"os"
	"strconv"
	"time"
)

const DefaultResponseMaxBytes = 2048

const DefaultSessionDrainTimeout = 5 * time.Second
const DefaultQuarantineMaxSize = 10000

// DefaultAuthRenewalWait is the default for Config.AuthRenewalWait. A healthy agent
// renews its workspace token halfway through the token's lifetime, so a rejected
// token that no renewal or control-plane delivery replaces within this window is
// worth surfacing. Override via MSG_AUTH_RENEWAL_WAIT.
const DefaultAuthRenewalWait = 15 * time.Minute

// Config holds tunable parameters for the message reporter.
// All values have sensible defaults; override via MSG_* environment variables.
type Config struct {
	// BatchMaxWait is the maximum time to wait before flushing a partial batch.
	BatchMaxWait time.Duration

	// BatchMaxSize is the maximum number of messages per HTTP POST.
	BatchMaxSize int

	// BatchMaxBytes is the maximum marshaled JSON payload size per batch.
	BatchMaxBytes int

	// MaxMessageContentBytes is the maximum message content size before
	// truncation. This should stay below the Worker request body limit so an
	// oversized single message does not make the batch permanently fail.
	MaxMessageContentBytes int

	// OutboxMaxSize is the maximum number of messages retained in the SQLite
	// outbox. When exceeded, Enqueue returns an error.
	OutboxMaxSize int

	// SessionDrainTimeout bounds the entire pre-relink drain, across all batches.
	SessionDrainTimeout time.Duration
	// QuarantineMaxSize bounds retained undelivered rows. At capacity a switch
	// fails closed; existing rows are never evicted.
	QuarantineMaxSize int

	// RetryInitial is the initial backoff delay after a transient HTTP failure.
	RetryInitial time.Duration

	// RetryMax is the maximum backoff delay between retries.
	RetryMax time.Duration

	// RetryMaxElapsed is the total elapsed time before giving up on a batch.
	RetryMaxElapsed time.Duration

	// HTTPTimeout is the per-request timeout for batch POST calls.
	HTTPTimeout time.Duration

	// ResponseMaxBytes bounds the amount of response body retained for retry
	// diagnostics when the control plane rejects a batch. It does not limit
	// recognising SAM's refusal, which reads up to samAnswerReadMaxBytes.
	ResponseMaxBytes int

	// AuthRenewalWait is how long delivery may stay paused on a rejected (401)
	// callback token before the pause is surfaced through OnAuthRenewalWaitExceeded.
	// Queued rows are kept either way; see credential.go.
	AuthRenewalWait time.Duration

	// OnAuthRenewalWaitExceeded, when set, is called once per pause that outlasts
	// AuthRenewalWait, so the owner can report it on a channel that does not depend
	// on the rejected workspace token.
	OnAuthRenewalWaitExceeded func(AuthRenewalWaitExceeded)

	// Endpoint is the control plane URL (without trailing slash).
	// The batch endpoint will be: {Endpoint}/api/workspaces/{workspaceId}/messages
	Endpoint string

	// WorkspaceID is the workspace identifier used in the API path.
	WorkspaceID string

	// ProjectID is the project this workspace belongs to.
	// If empty, the reporter is a no-op (workspace has no project).
	ProjectID string

	// SessionID is the chat session ID for this workspace.
	// If empty, the reporter is a no-op.
	SessionID string
}

// DefaultConfig returns a Config with production defaults.
// Override individual fields or call LoadConfigFromEnv for env-var–based loading.
func DefaultConfig() Config {
	return Config{
		BatchMaxWait:           2 * time.Second,
		BatchMaxSize:           50,
		BatchMaxBytes:          256 * 1024, // API MAX_MESSAGES_PAYLOAD_BYTES default
		MaxMessageContentBytes: 100 * 1024, // API MESSAGE_SIZE_THRESHOLD default
		OutboxMaxSize:          10000,
		SessionDrainTimeout:    DefaultSessionDrainTimeout,
		QuarantineMaxSize:      DefaultQuarantineMaxSize,
		RetryInitial:           1 * time.Second,
		RetryMax:               30 * time.Second,
		RetryMaxElapsed:        5 * time.Minute,
		HTTPTimeout:            10 * time.Second,
		ResponseMaxBytes:       DefaultResponseMaxBytes,
		AuthRenewalWait:        DefaultAuthRenewalWait,
	}
}

// LoadConfigFromEnv reads MSG_* environment variables and returns a Config
// with defaults for any unset values.
func LoadConfigFromEnv() Config {
	cfg := DefaultConfig()

	cfg.BatchMaxWait = envDuration("MSG_BATCH_MAX_WAIT", cfg.BatchMaxWait)
	cfg.BatchMaxSize = envInt("MSG_BATCH_MAX_SIZE", cfg.BatchMaxSize)
	cfg.BatchMaxBytes = envInt("MSG_BATCH_MAX_BYTES", cfg.BatchMaxBytes)
	cfg.MaxMessageContentBytes = envInt("MSG_MAX_MESSAGE_CONTENT_BYTES", cfg.MaxMessageContentBytes)
	cfg.SessionDrainTimeout = envDuration("MSG_SESSION_DRAIN_TIMEOUT", cfg.SessionDrainTimeout)
	cfg.QuarantineMaxSize = envInt("MSG_QUARANTINE_MAX_SIZE", cfg.QuarantineMaxSize)
	cfg.OutboxMaxSize = envInt("MSG_OUTBOX_MAX_SIZE", cfg.OutboxMaxSize)
	cfg.RetryInitial = envDuration("MSG_RETRY_INITIAL", cfg.RetryInitial)
	cfg.RetryMax = envDuration("MSG_RETRY_MAX", cfg.RetryMax)
	cfg.RetryMaxElapsed = envDuration("MSG_RETRY_MAX_ELAPSED", cfg.RetryMaxElapsed)
	cfg.HTTPTimeout = envDuration("MSG_HTTP_TIMEOUT", cfg.HTTPTimeout)
	cfg.ResponseMaxBytes = envInt("MSG_RESPONSE_MAX_BYTES", cfg.ResponseMaxBytes)
	cfg.AuthRenewalWait = envDuration("MSG_AUTH_RENEWAL_WAIT", cfg.AuthRenewalWait)

	cfg.Endpoint = os.Getenv("CONTROL_PLANE_URL")
	cfg.WorkspaceID = os.Getenv("WORKSPACE_ID")
	cfg.ProjectID = os.Getenv("PROJECT_ID")
	cfg.SessionID = os.Getenv("CHAT_SESSION_ID")

	return cfg
}

// envDuration reads a duration string from the environment.
func envDuration(key string, fallback time.Duration) time.Duration {
	v := os.Getenv(key)
	if v == "" {
		return fallback
	}
	d, err := time.ParseDuration(v)
	if err != nil {
		return fallback
	}
	return d
}

// envInt reads an integer from the environment.
func envInt(key string, fallback int) int {
	v := os.Getenv(key)
	if v == "" {
		return fallback
	}
	n, err := strconv.Atoi(v)
	if err != nil {
		return fallback
	}
	return n
}
