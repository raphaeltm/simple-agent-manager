package config

import "time"

// Node callback timing defaults, overridden by the corresponding environment
// settings in Load. Non-SAM responses never consume node identity authority.
const (
	DefaultNodeHeartbeatInterval = time.Minute
	// Default probes stay at the normal cadence: multiplying it after an edge
	// refusal would exceed the control plane heartbeat freshness window.
	DefaultNodeCallbackRetryMax          = DefaultNodeHeartbeatInterval
	DefaultNodeReadyRetryInitial         = 5 * time.Second
	DefaultNodeReadyMaxAttempts          = 3
	DefaultNodeCallbackRepairMinInterval = 10 * time.Second
	DefaultNodeCallbackRepairBodyBytes   = 16 * 1024
	MaxNodeCallbackRepairBodyBytes       = 1024 * 1024
	MaxNodeReadyMaxAttempts              = 10
)
