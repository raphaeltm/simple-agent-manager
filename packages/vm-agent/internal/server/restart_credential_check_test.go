package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"
)

func decodeRestartRefusal(t *testing.T, response *httptest.ResponseRecorder) string {
	t.Helper()
	if response.Code != http.StatusConflict {
		t.Fatalf("status = %d, want 409; body=%s", response.Code, response.Body.String())
	}
	var body struct {
		Error  string `json:"error"`
		Reason string `json:"reason"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &body); err != nil || body.Error == "" {
		t.Fatalf("refusal body = %s", response.Body.String())
	}
	return body.Reason
}

func assertNoRestart(t *testing.T, fx diagnosticAuthFixture, calls interface{ Load() int32 }) {
	t.Helper()
	// No wait needed: the signal goroutine starts only after the restart is claimed, and the
	// claim is checked below, synchronously after the handler returned.
	if calls.Load() != 0 {
		t.Fatal("a refused restart signalled the agent")
	}
	if fx.server.selfRestartRequested.Load() {
		t.Fatal("a refused restart left the restart claimed")
	}
}

// Each case leaves the server in a state where a restarted agent would load a credential the
// control plane rejects (or none), so the new process could not report.
func TestRestartAgentRefusesWhenTheSavedCredentialWouldSilenceTheServer(t *testing.T) {
	cases := []struct {
		name    string
		arrange func(t *testing.T, fx diagnosticAuthFixture)
		body    string
		reason  string
	}{
		{
			name: "no saved credential file (an agent that never persisted renewals)",
			arrange: func(t *testing.T, fx diagnosticAuthFixture) {
				armSavedCredential(t, fx, "", time.Now().Add(20*time.Hour))
				if err := os.Remove(fx.server.config.CallbackTokenFile); err != nil {
					t.Fatal(err)
				}
			},
			reason: restartRefusedSavedCredentialUnavailable,
		},
		{
			name: "no saved credential configured",
			arrange: func(t *testing.T, fx diagnosticAuthFixture) {
				armSavedCredential(t, fx, "", time.Now().Add(20*time.Hour))
				fx.server.config.CallbackTokenFile = ""
			},
			reason: restartRefusedSavedCredentialUnavailable,
		},
		{
			name: "saved credential is not a credential",
			arrange: func(t *testing.T, fx diagnosticAuthFixture) {
				armSavedCredential(t, fx, "", time.Now().Add(20*time.Hour))
				if err := os.WriteFile(fx.server.config.CallbackTokenFile, []byte("not-a-jwt"), 0600); err != nil {
					t.Fatal(err)
				}
			},
			reason: restartRefusedSavedCredentialInvalid,
		},
		{
			name: "saved credential expired: the first-boot credential an old agent never replaced",
			arrange: func(t *testing.T, fx diagnosticAuthFixture) {
				armSavedCredential(t, fx, "", time.Now().Add(20*time.Hour))
				expired := repairCallbackToken(t, fx, diagnosticAuthNodeID, "", time.Now().Add(-time.Minute))
				if err := os.WriteFile(fx.server.config.CallbackTokenFile, []byte(expired), 0600); err != nil {
					t.Fatal(err)
				}
			},
			reason: restartRefusedSavedCredentialInvalid,
		},
		{
			name: "saved credential names another node",
			arrange: func(t *testing.T, fx diagnosticAuthFixture) {
				armSavedCredential(t, fx, "", time.Now().Add(20*time.Hour))
				other := repairCallbackToken(t, fx, "another-node", "", time.Now().Add(20*time.Hour))
				if err := os.WriteFile(fx.server.config.CallbackTokenFile, []byte(other), 0600); err != nil {
					t.Fatal(err)
				}
			},
			reason: restartRefusedSavedCredentialInvalid,
		},
		{
			name: "saved credential carries a generation the control plane does not hold",
			arrange: func(t *testing.T, fx diagnosticAuthFixture) {
				armSavedCredential(t, fx, "retired-generation", time.Now().Add(20*time.Hour))
			},
			reason: restartRefusedSavedCredentialGeneration,
		},
		{
			name: "control plane holds a generation the saved credential lacks",
			arrange: func(t *testing.T, fx diagnosticAuthFixture) {
				armSavedCredential(t, fx, "", time.Now().Add(20*time.Hour))
			},
			body:   `{"savedCallbackCredential":{"minValidSeconds":3600,"callbackGeneration":"current-generation"}}`,
			reason: restartRefusedSavedCredentialGeneration,
		},
		{
			name: "saved credential expires inside the margin",
			arrange: func(t *testing.T, fx diagnosticAuthFixture) {
				armSavedCredential(t, fx, "", time.Now().Add(30*time.Minute))
			},
			reason: restartRefusedSavedCredentialExpiringSoon,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fx := newDiagnosticAuthFixture(t)
			defer fx.stop()
			calls := stubSelfRestartSignal(t)
			fx.server.config.SelfRestartDelay = 0
			tc.arrange(t, fx)
			body := tc.body
			if body == "" {
				body = validRestartBody
			}
			response := httptest.NewRecorder()
			fx.server.handleRestartAgent(response, restartRequestWithBody(fx.nodeToken, body))
			if got := decodeRestartRefusal(t, response); got != tc.reason {
				t.Fatalf("reason = %q, want %q", got, tc.reason)
			}
			if strings.Contains(response.Body.String(), "eyJ") {
				t.Fatal("refusal exposed credential material")
			}
			assertNoRestart(t, fx, calls)
		})
	}
}

// The allowed control: a saved credential the control plane accepts, valid well past the margin,
// restarts exactly as before. Covers both generation shapes.
func TestRestartAgentProceedsWhenTheSavedCredentialKeepsTheServerReporting(t *testing.T) {
	for name, tc := range map[string]struct{ generation, body string }{
		"VM node, no generation": {"", validRestartBody},
		"node with a generation": {"current-generation", `{"savedCallbackCredential":{"minValidSeconds":3600,"callbackGeneration":"current-generation"}}`},
	} {
		t.Run(name, func(t *testing.T) {
			fx := newDiagnosticAuthFixture(t)
			defer fx.stop()
			calls := stubSelfRestartSignal(t)
			fx.server.config.SelfRestartDelay = 0
			armSavedCredential(t, fx, tc.generation, time.Now().Add(20*time.Hour))
			response := httptest.NewRecorder()
			fx.server.handleRestartAgent(response, restartRequestWithBody(fx.nodeToken, tc.body))
			if response.Code != http.StatusAccepted {
				t.Fatalf("status = %d, want 202; body=%s", response.Code, response.Body.String())
			}
			waitForSignals(t, calls, 1)
		})
	}
}

// Every caller must state the precondition: a request without one (or a malformed one) is
// refused before anything is checked, so no caller can restart blind.
func TestRestartAgentRequiresThePrecondition(t *testing.T) {
	for name, body := range map[string]string{
		"empty body":        "",
		"no precondition":   `{}`,
		"generation absent": `{"savedCallbackCredential":{"minValidSeconds":3600}}`,
		"empty generation":  `{"savedCallbackCredential":{"minValidSeconds":3600,"callbackGeneration":""}}`,
		"no margin":         `{"savedCallbackCredential":{"minValidSeconds":0,"callbackGeneration":null}}`,
		"unknown field":     `{"savedCallbackCredential":{"minValidSeconds":3600,"callbackGeneration":null},"force":true}`,
		"two documents":     validRestartBody + validRestartBody,
		"trailing brace":    validRestartBody + "}",
		"trailing bracket":  validRestartBody + "]",
		"margin overflows":  `{"savedCallbackCredential":{"minValidSeconds":9223372036854775807,"callbackGeneration":null}}`,
		"over the size cap": `{"savedCallbackCredential":{"minValidSeconds":3600,"callbackGeneration":"` + strings.Repeat("g", restartPreconditionMaxBodyBytes) + `"}}`,
	} {
		t.Run(name, func(t *testing.T) {
			fx := newDiagnosticAuthFixture(t)
			defer fx.stop()
			calls := stubSelfRestartSignal(t)
			fx.server.config.SelfRestartDelay = 0
			armSavedCredential(t, fx, "", time.Now().Add(20*time.Hour))
			response := httptest.NewRecorder()
			fx.server.handleRestartAgent(response, restartRequestWithBody(fx.nodeToken, body))
			if response.Code != http.StatusBadRequest {
				t.Fatalf("status = %d, want 400; body=%s", response.Code, response.Body.String())
			}
			assertNoRestart(t, fx, calls)
		})
	}
}

// The check reads the saved credential only once it holds nodeCallbackMu, the lock renewal and
// repair hold while they persist: a write in progress when the restart arrives is seen whole.
func TestRestartAgentChecksTheSavedCredentialUnderTheCallbackLock(t *testing.T) {
	fx := newDiagnosticAuthFixture(t)
	defer fx.stop()
	calls := stubSelfRestartSignal(t)
	fx.server.config.SelfRestartDelay = 0
	armSavedCredential(t, fx, "", time.Now().Add(20*time.Hour))

	fx.server.nodeCallbackMu.Lock()
	done := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		response := httptest.NewRecorder()
		fx.server.handleRestartAgent(response, restartRequest(fx.nodeToken))
		done <- response
	}()
	select {
	case <-done:
		fx.server.nodeCallbackMu.Unlock()
		t.Fatal("restart decided without the callback lock")
	case <-time.After(50 * time.Millisecond):
	}
	// A writer holding the lock replaces the file with something a restart could not use.
	if err := os.WriteFile(fx.server.config.CallbackTokenFile, []byte("not-a-jwt"), 0600); err != nil {
		t.Fatal(err)
	}
	fx.server.nodeCallbackMu.Unlock()
	if got := decodeRestartRefusal(t, <-done); got != restartRefusedSavedCredentialInvalid {
		t.Fatalf("reason = %q", got)
	}
	assertNoRestart(t, fx, calls)
}

// Validation runs without the callback lock (it can fetch the JWKS), so the claim re-reads the
// file under the lock. A credential replaced in that gap is not the one that was checked: the
// restart is not claimed, and the control plane is told to ask again.
func TestRestartAgentRefusesTheClaimWhenTheCredentialChangedAfterTheCheck(t *testing.T) {
	fx := newDiagnosticAuthFixture(t)
	defer fx.stop()
	calls := stubSelfRestartSignal(t)
	fx.server.config.SelfRestartDelay = 0
	armSavedCredential(t, fx, "", time.Now().Add(20*time.Hour))
	checked := false
	fx.server.restartCheckedHook = func() {
		checked = true
		fx.server.nodeCallbackMu.Lock()
		defer fx.server.nodeCallbackMu.Unlock()
		if err := os.WriteFile(fx.server.config.CallbackTokenFile, []byte("not-a-jwt"), 0600); err != nil {
			t.Error(err)
		}
	}
	response := httptest.NewRecorder()
	fx.server.handleRestartAgent(response, restartRequest(fx.nodeToken))
	if !checked {
		t.Fatal("the credential check did not pass, so the gap was never reached")
	}
	if response.Code != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want 503; body=%s", response.Code, response.Body.String())
	}
	assertNoRestart(t, fx, calls)
}

// The margin is measured again at the claim, so time spent between the check and the claim
// (waiting for the lock or the JWKS) cannot let a credential that now falls inside it through.
func TestRestartAgentMeasuresTheMarginAgainAtTheClaim(t *testing.T) {
	fx := newDiagnosticAuthFixture(t)
	defer fx.stop()
	calls := stubSelfRestartSignal(t)
	fx.server.config.SelfRestartDelay = 0
	start := time.Now()
	armSavedCredential(t, fx, "", start.Add(90*time.Minute))
	clock := start
	fx.server.nodeRepairNow = func() time.Time { return clock }
	fx.server.restartCheckedHook = func() { clock = start.Add(45 * time.Minute) }
	response := httptest.NewRecorder()
	fx.server.handleRestartAgent(response, restartRequest(fx.nodeToken))
	if got := decodeRestartRefusal(t, response); got != restartRefusedSavedCredentialExpiringSoon {
		t.Fatalf("reason = %q", got)
	}
	assertNoRestart(t, fx, calls)
}

// Midpoint (rule 62): a renewal or a repair lands after the restart was allowed and before the
// process exits. Both persist before adopting, so the credential the new process loads is still
// one the control plane accepts, for longer than the checked margin.
func TestRestartAgentStaysSafeWhenACredentialWriteLandsAfterTheClaim(t *testing.T) {
	for _, writer := range []string{"heartbeat renewal", "operations repair"} {
		t.Run(writer, func(t *testing.T) {
			fx := newDiagnosticAuthFixture(t)
			defer fx.stop()
			calls := stubSelfRestartSignal(t)
			fx.server.config.SelfRestartDelay = time.Hour // hold the restart at its midpoint
			fx.server.errorReporter = newTestErrorReporter()
			current := armSavedCredential(t, fx, "", time.Now().Add(20*time.Hour))

			response := httptest.NewRecorder()
			fx.server.handleRestartAgent(response, restartRequest(fx.nodeToken))
			if response.Code != http.StatusAccepted || !fx.server.selfRestartRequested.Load() {
				t.Fatalf("restart not claimed: %d %s", response.Code, response.Body.String())
			}

			fresh := repairCallbackToken(t, fx, diagnosticAuthNodeID, "", time.Now().Add(24*time.Hour))
			switch writer {
			case "heartbeat renewal":
				if err := fx.server.refreshNodeCallbackToken(current, fx.server.callbackRevision, fresh); err != nil {
					t.Fatal(err)
				}
			case "operations repair":
				mux := http.NewServeMux()
				fx.server.setupRoutes(mux)
				repaired := httptest.NewRecorder()
				mux.ServeHTTP(repaired, callbackRepairRequest(fx.nodeToken, fresh))
				if repaired.Code != http.StatusOK {
					t.Fatalf("repair status %d: %s", repaired.Code, repaired.Body.String())
				}
			}

			fx.server.nodeCallbackMu.Lock()
			saved, ok := fx.server.readSavedNodeCallbackTokenLocked()
			fx.server.nodeCallbackMu.Unlock()
			reason, _, _ := fx.server.savedCredentialRefusal(saved, ok, restartPrecondition{minValid: time.Hour}, time.Now())
			if !ok || saved != fresh {
				t.Fatal("the write did not leave the new credential where a restarted agent loads it")
			}
			if reason != "" {
				t.Fatalf("the credential a restarted agent loads no longer satisfies the check: %s", reason)
			}
			if calls.Load() != 0 {
				t.Fatal("restart fired before its delay")
			}
		})
	}
}

func TestSystemInfoAdvertisesTheRestartCheck(t *testing.T) {
	fx, _, _, _ := metadataFixture(t)
	if !fx.server.nodeCallbackCredentialMetadata().RestartCheck {
		t.Fatal("this build checks its saved credential before a restart and must say so")
	}
}
