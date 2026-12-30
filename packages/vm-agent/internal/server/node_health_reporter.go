package server

import (
	"context"
	"encoding/json"
	"log/slog"
	"time"

	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/sysinfo"
)

// Transient transport/edge failures do not establish that SAM revoked the node.
// Keep probing at a bounded cadence; only a designed SAM rejection may stop it.
func (s *Server) startNodeHealthReporter() {
	if s.config.ControlPlaneURL == "" || s.config.NodeID == "" || s.getCallbackToken() == "" {
		return
	}
	// Ready remains explicit after provisioning; starting heartbeats must not
	// dispatch workspace creation before the host is ready.
	go func() {
		interval := s.config.HeartbeatInterval
		if interval <= 0 {
			interval = config.DefaultNodeHeartbeatInterval
		}
		delay := interval
		timer := time.NewTimer(delay)
		defer timer.Stop()
		for {
			select {
			case <-s.done:
				return
			case <-s.callbackResumeC:
				delay = interval
				timer.Reset(0)
			case <-timer.C:
				if s.controlPlaneCallbacksStopped() {
					timer.Reset(max(interval, s.nodeCallbackRetryMax()))
					continue
				}
				if s.sendNodeHeartbeat() {
					delay = interval
				} else {
					delay = nextNodeCallbackDelay(delay, max(interval, s.nodeCallbackRetryMax()))
				}
				timer.Reset(delay)
			}
		}
	}()
}

func (s *Server) nodeCallbackRetryMax() time.Duration {
	if s.config.NodeCallbackRetryMax > 0 {
		return s.config.NodeCallbackRetryMax
	}
	return config.DefaultNodeCallbackRetryMax
}

func nextNodeCallbackDelay(delay, ceiling time.Duration) time.Duration {
	if delay >= ceiling/2 {
		return ceiling
	}
	return 2 * delay
}

// SendNodeReady sends the one-time node-ready callback to the control plane.
// Call this AFTER system provisioning completes — not during server start.
func (s *Server) SendNodeReady() {
	delay := s.config.NodeReadyRetryInitial
	if delay <= 0 {
		delay = config.DefaultNodeReadyRetryInitial
	}
	attempts := s.config.NodeReadyMaxAttempts
	if attempts <= 0 {
		attempts = config.DefaultNodeReadyMaxAttempts
	}
	for attempt := 0; attempt < attempts; attempt++ {
		if s.controlPlaneCallbacksStopped() {
			return
		}
		if s.sendNodeReady() {
			return
		}
		if s.controlPlaneCallbacksStopped() {
			return
		}
		if attempt+1 == attempts {
			break
		}
		timer := time.NewTimer(delay)
		select {
		case <-s.done:
			timer.Stop()
			return
		case <-timer.C:
		}
		delay = nextNodeCallbackDelay(delay, s.nodeCallbackRetryMax())
	}
	slog.Warn("Node ready callback retry budget exhausted; heartbeat delivery remains active")
}

func (s *Server) sendNodeReady() bool {
	if s.controlPlaneCallbacksStopped() {
		return false
	}

	url := s.nodeControlPlaneURL() + "/api/nodes/" + s.config.NodeID + "/ready"
	payload := map[string]interface{}{"agentVersion": sysinfo.Version, "provisionTimings": provisioningTimingSummary(s.eventStore)}
	s.addDockerMode(context.Background(), payload)
	body, err := json.Marshal(payload)
	if err != nil {
		slog.Error("Node ready callback payload marshal failed", "error", err)
		return false
	}

	token, revision := s.nodeCallbackIdentity()
	resp, err := s.postNodeIdentityCallback(url, body, token)
	if err != nil {
		slog.Error("Node ready callback failed", "error", err)
		return false
	}
	defer resp.Body.Close()

	if s.nodeIdentityCallbackFailed(nodeReadyCallback, resp, token, revision) {
		return false
	}
	return true
}
