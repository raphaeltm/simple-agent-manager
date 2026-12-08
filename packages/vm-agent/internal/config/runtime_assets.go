package config

import "time"

const (
	DefaultRuntimeAssetsTimeout        = 15 * time.Second
	DefaultRuntimeAssetsAttemptTimeout = 5 * time.Second
	DefaultRuntimeAssetsMaxAttempts    = 3
	DefaultRuntimeAssetsRetryDelay     = 500 * time.Millisecond
)

// RuntimeAssetsRetryConfig bounds only the idempotent runtime-assets GET, never
// workspace/agent creation. The caller's provisioning deadline remains the ceiling.
type RuntimeAssetsRetryConfig struct {
	Timeout        time.Duration
	AttemptTimeout time.Duration
	MaxAttempts    int
	RetryDelay     time.Duration
}

func loadRuntimeAssetsRetryConfig() RuntimeAssetsRetryConfig {
	return RuntimeAssetsRetryConfig{
		Timeout:        getEnvDuration("RUNTIME_ASSETS_TIMEOUT", DefaultRuntimeAssetsTimeout),
		AttemptTimeout: getEnvDuration("RUNTIME_ASSETS_ATTEMPT_TIMEOUT", DefaultRuntimeAssetsAttemptTimeout),
		MaxAttempts:    getEnvInt("RUNTIME_ASSETS_MAX_ATTEMPTS", DefaultRuntimeAssetsMaxAttempts),
		RetryDelay:     getEnvDuration("RUNTIME_ASSETS_RETRY_DELAY", DefaultRuntimeAssetsRetryDelay),
	}.WithDefaults()
}

// WithDefaults also supports programmatic configurations used by embedded agents.
// Nonpositive overrides fall back to defaults; the total deadline bounds all attempts.
func (c RuntimeAssetsRetryConfig) WithDefaults() RuntimeAssetsRetryConfig {
	if c.Timeout <= 0 {
		c.Timeout = DefaultRuntimeAssetsTimeout
	}
	if c.AttemptTimeout <= 0 {
		c.AttemptTimeout = DefaultRuntimeAssetsAttemptTimeout
	}
	if c.MaxAttempts <= 0 {
		c.MaxAttempts = DefaultRuntimeAssetsMaxAttempts
	}
	if c.RetryDelay <= 0 {
		c.RetryDelay = DefaultRuntimeAssetsRetryDelay
	}
	return c
}
