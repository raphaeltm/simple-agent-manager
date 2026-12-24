package server

import (
	"context"
	"fmt"
	"net/http"
	"strings"
	"testing"
)

const approvedTestKey = "synthetic-assigned-key"

// keyedApproved prepares a run whose key arrives only through the real
// authorize callback.
func keyedApproved(t *testing.T, script string) (*approvedHarness, approvedCommandJob) {
	t.Helper()
	h := newApprovedHarness(t)
	j := h.job()
	j.Command.SecretName = "reader"
	j.Command.Requires = []string{"test-first"}
	j.Command.Argv = []string{"sh", "-c", script}
	h.authorize = func(w http.ResponseWriter, r *http.Request) {
		value := approvedTestKey
		writeJSON(w, 200, approvedCommandLaunch{Allowed: true, Secret: &value})
	}
	return h, j
}

func (h *approvedHarness) run(t *testing.T, j approvedCommandJob) approvedCommandResult {
	t.Helper()
	if rec := h.start(t, context.Background(), j); rec.Code != 202 {
		t.Fatalf("start %d: %s", rec.Code, rec.Body.String())
	}
	return h.wait(t, j.RunID)
}

// assertNowhere checks every place a run leaves behind: the stored record, the
// callback to the control plane and the status read.
func (h *approvedHarness) assertNowhere(t *testing.T, j approvedCommandJob, result approvedCommandResult, values ...string) {
	t.Helper()
	record, err := h.s.store.GetJob(j.RunID)
	if err != nil {
		t.Fatal(err)
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if len(h.finishes) != 1 || h.finishes[0].Output != result.Output {
		t.Fatalf("callback and status disagree: finishes=%d", len(h.finishes))
	}
	for _, value := range values {
		for place, text := range map[string]string{"record": record.ResultJSON, "callback": h.finishes[0].Output, "status": result.Output} {
			if strings.Contains(text, value) {
				t.Fatalf("private value in %s", place)
			}
		}
	}
}

func TestApprovedCommandReturnsKeyedOutputRedacted(t *testing.T) {
	h, j := keyedApproved(t, `test -f ignored-setup || exit 9
printf 'out <%s> seen' "$SAM_COMMAND_SECRET"
printf 'err <%s> seen' "$SAM_COMMAND_SECRET" >&2`)
	// A stale inherited value must not reach setup, Git or the command.
	h.s.secretExecBaseEnv = append(h.s.secretExecBaseEnv, "SAM_COMMAND_SECRET=stale-synthetic")
	j.Command.SetupArgv = []string{"sh", "-c", `echo setup-noise; test -z "${SAM_COMMAND_SECRET+x}" && touch ignored-setup`}

	result := h.run(t, j)
	if result.Status != "passed" || !result.Redacted || result.PatternRedacted || result.Truncated {
		t.Fatalf("status=%s reason=%s redacted=%v pattern=%v truncated=%v", result.Status, result.Reason, result.Redacted, result.PatternRedacted, result.Truncated)
	}
	if want := "out <[REDACTED]> seen\nerr <[REDACTED]> seen"; result.Output != want {
		t.Fatalf("output %q", result.Output)
	}
	h.assertNowhere(t, j, result, approvedTestKey, "stale-synthetic", "setup-noise", h.token)
}

func TestApprovedCommandKeepsOutputWhenItDoesNotPass(t *testing.T) {
	const show = `printf 'saw %s' "$SAM_COMMAND_SECRET"; `
	for name, tc := range map[string]struct {
		script, status, reason string
		timeoutMs              int
	}{
		"fails":            {show + "exit 3", "failed", "command_failed", 0},
		"changes a file":   {show + "echo edit > tracked", "failed", "dirty", 0},
		"runs out of time": {show + "sleep 30", "timed_out", "timed_out", 1500},
	} {
		t.Run(name, func(t *testing.T) {
			h, j := keyedApproved(t, tc.script)
			if tc.timeoutMs != 0 {
				j.Command.TimeoutMs = tc.timeoutMs
			}
			result := h.run(t, j)
			if result.Status != tc.status || result.Reason != tc.reason || result.Output != "saw [REDACTED]" || !result.Redacted {
				t.Fatalf("status=%s reason=%s output=%q", result.Status, result.Reason, result.Output)
			}
			h.assertNowhere(t, j, result, approvedTestKey)
		})
	}
}

func TestApprovedCommandOutputBoundsAndPatterns(t *testing.T) {
	t.Setenv("APPROVED_COMMAND_OUTPUT_BYTES", "80")
	unknown := strings.Repeat("a1B2", 6)
	h, j := keyedApproved(t, fmt.Sprintf(`printf '%%0200d saw <%%s>' 0 "$SAM_COMMAND_SECRET"; printf 'Bearer %s' >&2`, unknown))
	result := h.run(t, j)
	if result.Status != "passed" || !result.Truncated || !result.PatternRedacted {
		t.Fatalf("status=%s truncated=%v pattern=%v output=%q", result.Status, result.Truncated, result.PatternRedacted, result.Output)
	}
	if want := strings.Repeat("0", 23) + " saw <[REDACTED]>\nBearer [REDACTED]"; result.Output != want {
		t.Fatalf("output %q", result.Output)
	}
	h.assertNowhere(t, j, result, unknown, approvedTestKey)
}

// Ordinary output that merely mentions a credential word survives the store,
// so what the agent reads is what the flags describe.
func TestApprovedCommandWithoutKeyUsesTheSameRedaction(t *testing.T) {
	h := newApprovedHarness(t)
	j := h.job()
	j.Command.Argv = []string{"printf", `password: wrong, jwt=expired"`}
	result := h.run(t, j)
	if result.Status != "passed" || result.Output != `password: wrong, jwt=expired"` || result.Redacted || result.PatternRedacted {
		t.Fatalf("status=%s output=%q redacted=%v", result.Status, result.Output, result.Redacted)
	}
}
