package config

import "time"

const (
	DefaultMacToolCheckInterval = 6 * time.Hour
	DefaultMacToolCheckTimeout  = 2 * time.Minute
	DefaultMacToolCheckMaxBytes = 256 * 1024
)

// MacToolChecks bounds read-only Apple update discovery, separately from token renewal.
type MacToolChecks struct {
	Interval time.Duration
	Timeout  time.Duration
	MaxBytes int
}

func LoadMacToolChecks() MacToolChecks {
	return MacToolChecks{
		Interval: positiveDurationOr(getEnvDuration("MACHINE_MAC_TOOL_CHECK_INTERVAL", DefaultMacToolCheckInterval), DefaultMacToolCheckInterval),
		Timeout:  positiveDurationOr(getEnvDuration("MACHINE_MAC_TOOL_CHECK_TIMEOUT", DefaultMacToolCheckTimeout), DefaultMacToolCheckTimeout),
		MaxBytes: max(1, getEnvInt("MACHINE_MAC_TOOL_CHECK_MAX_BYTES", DefaultMacToolCheckMaxBytes)),
	}
}
