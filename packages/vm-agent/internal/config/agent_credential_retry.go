package config

import (
	"time"

	"github.com/workspace/vm-agent/internal/callbackretry"
)

const (
	DefaultAgentCredentialRetryTimeout      = 30 * time.Second
	DefaultAgentCredentialRequestTimeout    = 5 * time.Second
	DefaultAgentCredentialRetryInitialDelay = time.Second
	DefaultAgentCredentialRetryMaxDelay     = 5 * time.Second
	DefaultAgentCredentialRetryMaxAttempts  = 6
)

func DefaultAgentCredentialRetry() callbackretry.Config {
	return callbackretry.Config{InitialDelay: DefaultAgentCredentialRetryInitialDelay,
		MaxDelay: DefaultAgentCredentialRetryMaxDelay, MaxElapsed: DefaultAgentCredentialRetryTimeout,
		MaxAttempts: DefaultAgentCredentialRetryMaxAttempts}
}

func loadAgentCredentialRetry() callbackretry.Config {
	return callbackretry.Config{
		InitialDelay: positiveDurationOr(getEnvDuration("AGENT_CREDENTIAL_RETRY_INITIAL_DELAY", DefaultAgentCredentialRetryInitialDelay), DefaultAgentCredentialRetryInitialDelay),
		MaxDelay:     positiveDurationOr(getEnvDuration("AGENT_CREDENTIAL_RETRY_MAX_DELAY", DefaultAgentCredentialRetryMaxDelay), DefaultAgentCredentialRetryMaxDelay),
		MaxElapsed:   positiveDurationOr(getEnvDuration("AGENT_CREDENTIAL_RETRY_TIMEOUT", DefaultAgentCredentialRetryTimeout), DefaultAgentCredentialRetryTimeout),
		MaxAttempts:  getEnvInt("AGENT_CREDENTIAL_RETRY_MAX_ATTEMPTS", DefaultAgentCredentialRetryMaxAttempts),
	}
}
