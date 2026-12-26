package server

import (
	"context"
	"log/slog"
	"math"
	"net/http"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/workspace/vm-agent/internal/eventstore"
)

// Fixed protocol vocabulary prevents paths, command lines and errors becoming labels.
var lifecyclePhaseNames = []string{
	"packages", "docker", "buildx-plugin", "compose-plugin", "docker-model-runner", "firewall", "tls-permissions",
	"nodejs-install", "devcontainer-cli", "image-prepull", "journald-config",
	"docker-restart", "metadata-block", "system_wait", "git_token", "runtime_assets",
	"workspace_prepare", "prepare", "wip_capture", "wip_upload", "home_capture",
	"home_upload", "complete", "metadata", "workspace", "home_restore", "git_restore",
	"agent_restore", "verify",
	"volume_create", "git_clone", "devcontainer_cache", "devcontainer_up", "gh_cli", "git_creds", "git_identity", "sam_env",
}

type lifecycleTiming struct {
	Phase      string `json:"phase"`
	DurationMs int64  `json:"durationMs"`
}

func knownLifecyclePhase(phase string) bool {
	for _, name := range lifecyclePhaseNames {
		if name == phase {
			return true
		}
	}
	return false
}

// One operation owns this recorder on its synchronous execution goroutine.
type lifecycleTimings struct {
	mu        sync.Mutex
	starts    map[string]time.Time
	phase     string
	since     time.Time
	durations map[string]int64
}

type lifecycleTimingsContextKey struct{}

func startLifecycleTimings(ctx context.Context, phase string) (context.Context, *lifecycleTimings) {
	timings := &lifecycleTimings{since: time.Now(), durations: make(map[string]int64), starts: make(map[string]time.Time)}
	timings.next(phase)
	return context.WithValue(ctx, lifecycleTimingsContextKey{}, timings), timings
}

func (t *lifecycleTimings) next(phase string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	now := time.Now()
	if knownLifecyclePhase(t.phase) {
		t.durations[t.phase] += now.Sub(t.since).Milliseconds()
	}
	t.phase, t.since = phase, now
}

func nextLifecyclePhase(ctx context.Context, phase string) {
	if t, ok := ctx.Value(lifecycleTimingsContextKey{}).(*lifecycleTimings); ok {
		t.next(phase)
	}
}

// currentPhase is the phase running right now; at failure time it names the failed step.
func (t *lifecycleTimings) currentPhase() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.phase
}

func (t *lifecycleTimings) summary() []lifecycleTiming {
	t.next("")
	t.mu.Lock()
	defer t.mu.Unlock()
	result := make([]lifecycleTiming, 0, len(t.durations))
	for _, phase := range lifecyclePhaseNames {
		if duration, ok := t.durations[phase]; ok {
			result = append(result, lifecycleTiming{phase, duration})
		}
	}
	return result
}

// lifecycleErrorTailBytes bounds the error text sent with a failed sleep/wake trace. The
// END is kept: command failures wrap stderr, and the reason is on its last lines.
const lifecycleErrorTailBytes = 2000

// lifecycleErrorTail redacts and bounds an operation error for the step trace, keeping its tail.
func lifecycleErrorTail(err error) string {
	if err == nil {
		return ""
	}
	return lifecycleErrorTailText(err.Error())
}

// lifecycleErrorTailText sanitizes, strips control characters from and bounds trace text.
func lifecycleErrorTailText(text string) string {
	if text == "" {
		return ""
	}
	redacted := strings.Map(func(char rune) rune {
		if (char < 0x20 && char != '\n') || char == 0x7f {
			return ' '
		}
		return char
	}, sanitizeSnapshotDiagnostic(text))
	if len(redacted) <= lifecycleErrorTailBytes {
		return redacted
	}
	start := len(redacted) - lifecycleErrorTailBytes
	for start < len(redacted) && !utf8.RuneStart(redacted[start]) {
		start++
	}
	return redacted[start:]
}

// lifecycleTimingPayload is the one callback body. Older control planes ignore the trace
// fields; newer ones persist sleep/wake traces (session_snapshot_traces) and accept bodies
// without them from older agents (rule 54).
func lifecycleTimingPayload(t *lifecycleTimings, operation, chatSessionID string, operationErr error) map[string]interface{} {
	return snapshotLifecycleTimingPayload(t, operation, chatSessionID, operationErr, nil)
}

// snapshotTraceDegradation describes a capture that ran to completion but produced a snapshot
// that is not complete (any status other than available). Its trace outcome is "degraded",
// never "success": before this, every capture whose artifact uploads failed was traced as a
// success, so the 2026-12-02..07 credential outage left no trace of a failure.
type snapshotTraceDegradation struct {
	failedPhase string
	reason      string
}

// snapshotLifecycleOperations carry a per-chat step trace; provisioning summaries do not.
func snapshotLifecycleOperation(operation string) bool {
	return operation == "sleep" || operation == "wake" || operation == "checkpoint"
}

func snapshotLifecycleTimingPayload(t *lifecycleTimings, operation, chatSessionID string, operationErr error, degradation *snapshotTraceDegradation) map[string]interface{} {
	failedPhase := ""
	if operationErr != nil {
		failedPhase = t.currentPhase()
	} else if degradation != nil {
		failedPhase = degradation.failedPhase
	}
	phases := t.summary()
	outcome := "success"
	if operationErr != nil {
		outcome = "error"
	} else if degradation != nil {
		outcome = "degraded"
	}
	payload := map[string]interface{}{"operation": operation, "outcome": outcome, "phases": phases}
	if !snapshotLifecycleOperation(operation) {
		return payload
	}
	if chatSessionID != "" {
		payload["chatSessionId"] = chatSessionID
	}
	if operationErr != nil || degradation != nil {
		if knownLifecyclePhase(failedPhase) {
			payload["failedPhase"] = failedPhase
		}
		if operationErr != nil {
			payload["errorTail"] = lifecycleErrorTail(operationErr)
		} else {
			payload["errorTail"] = lifecycleErrorTailText(degradation.reason)
		}
	}
	return payload
}

// Telemetry must never extend startup or change its outcome. Exactly one bounded
// best-effort callback per operation; no retries, queue, or per-phase DB writes.
func (s *Server) finishLifecycleTimings(t *lifecycleTimings, operation, workspaceID, chatSessionID, token string, operationErr error) {
	s.finishSnapshotLifecycleTimings(t, operation, workspaceID, chatSessionID, token, operationErr, nil)
}

func (s *Server) finishSnapshotLifecycleTimings(t *lifecycleTimings, operation, workspaceID, chatSessionID, token string, operationErr error, degradation *snapshotTraceDegradation) {
	payload := snapshotLifecycleTimingPayload(t, operation, chatSessionID, operationErr, degradation)
	if s.config == nil || s.config.ControlPlaneURL == "" || token == "" {
		return
	}
	timeout := s.sessionSnapshotProgressReportTimeout()
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), timeout)
		defer cancel()
		var response map[string]interface{}
		if err := s.doSnapshotJSON(ctx, http.MethodPost, workspaceID, "/lifecycle-timings", token, payload, &response); err != nil {
			// Do not log callback response bodies: telemetry cannot become an error-data channel.
			slog.Debug("Lifecycle timing summary delivery failed", "operation", operation, "workspaceId", workspaceID)
		}
	}()
}

func provisioningTimingSummary(es *eventstore.Store) []lifecycleTiming {
	if es == nil {
		return nil
	}
	// Each fixed provisioning phase emits at most start and terminal events.
	events, err := es.ListByTypePrefix("provision.", len(lifecyclePhaseNames)*2)
	if err != nil {
		return nil
	}
	durations := make(map[string]int64)
	for _, event := range events {
		phase := strings.TrimPrefix(event.Type, "provision.")
		if !knownLifecyclePhase(phase) {
			continue
		}
		status, _ := event.Detail["status"].(string)
		duration, ok := event.Detail["durationMs"].(float64)
		if (status == "completed" || status == "failed") && ok && duration >= 0 && duration < float64(math.MaxInt64) && !math.IsInf(duration, 0) && !math.IsNaN(duration) {
			durations[phase] = int64(duration)
		}
	}
	result := make([]lifecycleTiming, 0, len(durations))
	for _, phase := range lifecyclePhaseNames {
		if duration, ok := durations[phase]; ok {
			result = append(result, lifecycleTiming{phase, duration})
		}
	}
	return result
}

// Observe explicit bootstrap spans without accepting their free-text messages.
func (t *lifecycleTimings) observe(phase, status string) {
	if !knownLifecyclePhase(phase) {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if status == "started" {
		t.starts[phase] = time.Now()
		return
	}
	if start, ok := t.starts[phase]; ok && (status == "completed" || status == "failed") {
		t.durations[phase] += time.Since(start).Milliseconds()
		delete(t.starts, phase)
	}
}
