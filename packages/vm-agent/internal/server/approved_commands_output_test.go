package server

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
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

// SAM keeps this output for project members, so a value that follows a credential
// word is masked and flagged. Other text survives the store unchanged.
func TestApprovedCommandWithoutKeyMasksNamedCredentials(t *testing.T) {
	for _, test := range []struct {
		printed, output string
		masked          bool
	}{
		{`password: hunter2, jwt=expired"`, `password: [REDACTED], jwt=expired"`, true},
		{`GET /x?sig=abc123&page=2`, `GET /x?sig=[REDACTED]&page=2`, true},
		{`3 tokens parsed, jwt=expired"`, `3 tokens parsed, jwt=expired"`, false},
	} {
		h := newApprovedHarness(t)
		j := h.job()
		j.Command.Argv = []string{"printf", "%s", test.printed}
		result := h.run(t, j)
		if result.Status != "passed" || result.Output != test.output || result.Redacted || result.PatternRedacted != test.masked {
			t.Fatalf("status=%s output=%q pattern=%v", result.Status, result.Output, result.PatternRedacted)
		}
	}
}

func (h *approvedHarness) useKey(key string) {
	h.authorize = func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, approvedCommandLaunch{Allowed: true, Secret: &key})
	}
}

func TestApprovedCommandCancelledKeepsRedactedOutput(t *testing.T) {
	h, j := keyedApproved(t, `printf 'saw %s' "$SAM_COMMAND_SECRET"; touch ignored-printed; sleep 30`)
	if rec := h.start(t, context.Background(), j); rec.Code != 202 {
		t.Fatalf("start %d", rec.Code)
	}
	for deadline := time.Now().Add(4 * time.Second); ; time.Sleep(5 * time.Millisecond) {
		if _, err := os.Stat(filepath.Join(h.dir, "ignored-printed")); err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("command never printed")
		}
	}
	h.stopAttempt(t, "cancel", j.RunID)
	result := h.wait(t, j.RunID)
	if result.Status != "cancelled" || result.Output != "saw [REDACTED]" || !result.Redacted {
		t.Fatalf("status=%s output=%q redacted=%v", result.Status, result.Output, result.Redacted)
	}
	h.assertNowhere(t, j, result, approvedTestKey)
}

// A key is often pasted with a line break, and scripts trim it before use.
func TestApprovedCommandRedactsAKeyPrintedWithoutItsWhitespace(t *testing.T) {
	h, j := keyedApproved(t, `k=$(printf %s "$SAM_COMMAND_SECRET"); printf 'bad key %s.' $k`)
	h.useKey(" " + approvedTestKey + "\n")
	result := h.run(t, j)
	if result.Output != "bad key [REDACTED]." || !result.Redacted {
		t.Fatalf("output=%q redacted=%v", result.Output, result.Redacted)
	}
	h.assertNowhere(t, j, result, approvedTestKey)
}

func TestApprovedCommandRedactsEachLineOfAKey(t *testing.T) {
	first, second := "first-synthetic-line", "second-synthetic-line"
	h, j := keyedApproved(t, `printf %s "$SAM_COMMAND_SECRET" | sed 's/^/log: /'; printf '%s' "${SAM_COMMAND_SECRET#*
}" >&2`)
	h.useKey(first + "\n" + second)
	result := h.run(t, j)
	if want := "log: [REDACTED]\nlog: [REDACTED]\n[REDACTED]"; result.Output != want {
		t.Fatalf("output %q", result.Output)
	}
	h.assertNowhere(t, j, result, first, second)
}

// SAM stores this output for project members, so a credential the run was not
// given is masked by its form, and one after "Bearer" even when the kept text
// starts at its value.
func TestApprovedCommandMasksCredentialsItWasNotGiven(t *testing.T) {
	token := "ghs_" + strings.Repeat("a1B2", 9)
	private := "-----BEGIN PRIVATE " + "KEY-----\nc3ludGhldGlj\n-----END PRIVATE " + "KEY-----"
	h := newApprovedHarness(t)
	j := h.job()
	j.Command.Argv = []string{"printf", "%s\n%s\nhttps://user:hunter2abc@example.invalid/x", token, private}
	result := h.run(t, j)
	if want := "[REDACTED]\n[REDACTED]\nhttps://[REDACTED]example.invalid/x"; strings.ReplaceAll(result.Output, "]@", "]") != want || !result.PatternRedacted || result.Redacted {
		t.Fatalf("output=%q pattern=%v", result.Output, result.PatternRedacted)
	}
	h.assertNowhere(t, j, result, token, "c3ludGhldGlj", "hunter2abc")
}

func TestApprovedCommandMasksBeforeCutting(t *testing.T) {
	value := strings.Repeat("a1B2", 6)
	t.Setenv("APPROVED_COMMAND_OUTPUT_BYTES", fmt.Sprint(2*(len(value)+len(" done"))))
	h := newApprovedHarness(t)
	j := h.job()
	j.Command.Argv = []string{"printf", "Bearer " + value + " done"}
	result := h.run(t, j)
	if !strings.HasSuffix(result.Output, "[REDACTED] done") || !result.PatternRedacted {
		t.Fatalf("output=%q pattern=%v", result.Output, result.PatternRedacted)
	}
	h.assertNowhere(t, j, result, value)
}

// The runner's own cut can hide the word that names a credential. Masking the rest
// then shrinks the text, which must neither bring that unnamed remainder back nor
// cost the output that follows the masked value.
func TestApprovedCommandDropsTheContextBeforeTheCut(t *testing.T) {
	t.Setenv("APPROVED_COMMAND_OUTPUT_BYTES", "8000")
	for name, script := range map[string]string{
		"value inside the context":     `printf 'password=%s' "$(printf '%03000d' 0 | tr 0 x)"; printf ' token=%s row 3 failed' "$(printf '%05500d' 0 | tr 0 y)"`,
		"value across the context end": `printf 'password=%s' "$(printf '%03000d' 0 | tr 0 x)"; printf ' Bearer %s row 3 failed' "$(printf '%07000d' 0 | tr 0 y)"`,
	} {
		h := newApprovedHarness(t)
		j := h.job()
		j.Command.Argv = []string{"sh", "-c", script}
		result := h.run(t, j)
		if result.Status != "passed" || !result.Truncated || !result.PatternRedacted {
			t.Fatalf("%s: status=%s truncated=%v pattern=%v", name, result.Status, result.Truncated, result.PatternRedacted)
		}
		if strings.Contains(result.Output, "xx") || strings.Contains(result.Output, "yy") || !strings.HasSuffix(result.Output, " row 3 failed") {
			t.Fatalf("%s: output=%.80q", name, result.Output)
		}
	}
}

func TestApprovedCommandCutsBetweenCharacters(t *testing.T) {
	t.Setenv("APPROVED_COMMAND_OUTPUT_BYTES", "16")
	for printed, want := range map[string]string{
		"界界界界":       "界界",       // 8 bytes would start inside the second character
		"😀😀😀x":       "😀x",       // 8 bytes would start inside the second character
		"abcdefghij": "cdefghij", // one byte each: nothing more is dropped
	} {
		h := newApprovedHarness(t)
		j := h.job()
		j.Command.Argv = []string{"printf", "%s", printed}
		if result := h.run(t, j); result.Output != want || !result.Truncated {
			t.Fatalf("%q was kept as %q, truncated=%v", printed, result.Output, result.Truncated)
		}
	}
}

// apps/api/tests/integration/approved-commands.test.ts posts the same file to
// the finish route, so neither side can rename a field alone.
func TestApprovedCommandResultMatchesTheControlPlaneContract(t *testing.T) {
	fixture, err := os.ReadFile(filepath.Join("testdata", "approved_command_result.json"))
	if err != nil {
		t.Fatal(err)
	}
	var result approvedCommandResult
	if err := decodeOneJSON(bytes.NewReader(fixture), &result); err != nil {
		t.Fatal(err)
	}
	for i, fields := 0, reflect.ValueOf(result); i < fields.NumField(); i++ {
		if fields.Field(i).IsZero() {
			t.Fatalf("fixture leaves %s empty", fields.Type().Field(i).Name)
		}
	}
	raw, err := json.MarshalIndent(result, "", "  ")
	if err != nil || string(raw) != strings.TrimSpace(string(fixture)) {
		t.Fatalf("result is written as %s", raw)
	}
}

// The largest escaped result must fit the control plane's default callback body.
func TestApprovedCommandLargestResultFitsTheCallback(t *testing.T) {
	h, j := keyedApproved(t, `head -c 100000 /dev/zero; head -c 100000 /dev/zero >&2`)
	result := h.run(t, j)
	raw, err := json.Marshal(result)
	if err != nil || !result.Truncated || len(result.Output) < defaultApprovedOutputBytes || len(raw) > 256<<10 {
		t.Fatalf("truncated=%v output=%d body=%d", result.Truncated, len(result.Output), len(raw))
	}
}

func TestApprovedCommandReportsTheOutcomeWhenOutputIsRefused(t *testing.T) {
	t.Setenv("APPROVED_COMMAND_CALLBACK_RETRY_MS", "1")
	h, j := keyedApproved(t, `printf 'saw %s' "$SAM_COMMAND_SECRET"`)
	h.finishStatus = http.StatusBadRequest
	result := h.run(t, j)
	h.mu.Lock()
	defer h.mu.Unlock()
	if len(h.finishes) != 2 || h.finishes[0].Output != "saw [REDACTED]" {
		t.Fatalf("finishes %d", len(h.finishes))
	}
	if bare := h.finishes[1]; bare.Status != "passed" || bare.CommitSHA == nil || bare.Output != approvedOutputRefused || bare.Redacted {
		t.Fatal("the second report must carry the outcome and say the output was lost")
	}
	if result.Output != "saw [REDACTED]" {
		t.Fatal("the VM lost the output it still holds")
	}
}

func TestApprovedCommandReportsOutputAfterARestart(t *testing.T) {
	t.Setenv("APPROVED_COMMAND_CALLBACK_MAX_ATTEMPTS", "1")
	h, j := keyedApproved(t, `printf 'saw %s' "$SAM_COMMAND_SECRET"`)
	h.finishStatus = http.StatusServiceUnavailable
	h.run(t, j)
	h.mu.Lock()
	h.finishStatus = http.StatusOK
	h.mu.Unlock()
	t.Setenv("APPROVED_COMMAND_CALLBACK_MAX_ATTEMPTS", "2")
	h.s.recoverApprovedCommands(context.Background())
	h.mu.Lock()
	defer h.mu.Unlock()
	if len(h.finishes) != 2 || h.finishes[1].Output != "saw [REDACTED]" || !h.finishes[1].Redacted {
		t.Fatalf("finishes %d", len(h.finishes))
	}
}

func TestApprovedCommandSetupMayLeaveAProcessRunning(t *testing.T) {
	h, j := keyedApproved(t, `printf ok`)
	j.Command.SetupArgv = []string{"sh", "-c", "setsid sleep 20 & sleep 0.3"}
	// Longer than the run may take, so only the discard can let it pass.
	t.Setenv("SECRET_EXEC_TRANSPORT_GRACE_MS", "8000")
	j.Command.TimeoutMs = 4000
	if result := h.run(t, j); result.Status != "passed" || result.Output != "ok" {
		t.Fatalf("status=%s reason=%s", result.Status, result.Reason)
	}
}

func TestApprovedCommandRunsAsTheContainerUser(t *testing.T) {
	h, j := keyedApproved(t, `printf 'saw %s' "$SAM_COMMAND_SECRET"`)
	docker, calls := fakeDevcontainerDockerCLI(t)
	previous := dockerBinaryPath
	dockerBinaryPath = docker
	t.Cleanup(func() { dockerBinaryPath = previous })
	h.s.secretExecContextResolver = func(context.Context, string, string) (string, string, string, error) {
		return confinementContainerID, "node", h.dir, nil
	}
	result := h.run(t, j)
	if result.Status != "passed" || result.Output != "saw [REDACTED]" {
		t.Fatalf("status=%s reason=%s output=%q", result.Status, result.Reason, result.Output)
	}
	runs := 0
	for _, call := range calls() {
		if strings.HasPrefix(call, "exec -i") {
			runs++
			if !strings.HasPrefix(call, "exec -i -u node -w "+h.dir+" "+confinementContainerID+" ") {
				t.Fatal("a command ran outside the session's user or directory")
			}
		}
		if strings.Contains(call, approvedTestKey) {
			t.Fatal("docker arguments contain the key")
		}
	}
	if runs == 0 {
		t.Fatal("nothing ran in the container")
	}
	h.assertNowhere(t, j, result, approvedTestKey)
}
