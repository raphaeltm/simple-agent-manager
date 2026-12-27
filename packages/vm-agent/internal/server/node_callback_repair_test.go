package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/workspace/vm-agent/internal/auth"
)

func repairCallbackToken(t *testing.T, fx diagnosticAuthFixture, nodeID, generation string, expires time.Time, mutators ...func(*auth.Claims)) string {
	t.Helper()
	claims := auth.Claims{RegisteredClaims: jwt.RegisteredClaims{Issuer: "test-issuer", Subject: nodeID, Audience: jwt.ClaimStrings{"workspace-callback"}, IssuedAt: jwt.NewNumericDate(time.Now()), ExpiresAt: jwt.NewNumericDate(expires)}, Workspace: nodeID, Type: "callback", Scope: "node", CallbackGeneration: generation}
	for _, mutate := range mutators {
		mutate(&claims)
	}
	token := jwt.NewWithClaims(jwt.SigningMethodRS256, claims)
	token.Header["kid"] = "diagnostic-test-key"
	signed, err := token.SignedString(fx.signingKey)
	if err != nil {
		t.Fatal("could not sign fixture")
	}
	return signed
}

func callbackRepairRequest(token, credential string) *http.Request {
	body, _ := json.Marshal(map[string]string{"callbackToken": credential})
	r := httptest.NewRequest(http.MethodPost, "/admin/repair-callbacks", strings.NewReader(string(body)))
	r.Header.Set("Content-Type", "application/json")
	if token != "" {
		r.Header.Set("Authorization", "Bearer "+token)
	}
	return r
}

func TestNodeCallbackRepairThroughManagementRouteResumesHeartbeat(t *testing.T) {
	fx := newDiagnosticAuthFixture(t)
	defer fx.stop()
	s := fx.server
	old := repairCallbackToken(t, fx, diagnosticAuthNodeID, "same-runtime", time.Now().Add(-time.Hour))
	fresh := repairCallbackToken(t, fx, diagnosticAuthNodeID, "same-runtime", time.Now().Add(time.Hour))
	var requests atomic.Int32
	healthy := make(chan struct{}, 1)
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		w.Header().Set("Content-Type", "application/json")
		if r.Header.Get("Authorization") != "Bearer "+fresh {
			w.WriteHeader(401)
			_, _ = w.Write([]byte(samRejectionBody(401)))
			return
		}
		_, _ = w.Write([]byte(`{"status":"running","healthStatus":"healthy"}`))
		select {
		case healthy <- struct{}{}:
		default:
		}
	}))
	defer cp.Close()
	s.config.ControlPlaneURL = cp.URL
	s.config.CallbackToken = old
	s.callbackToken = old
	s.config.CallbackTokenFile = filepath.Join(t.TempDir(), "callback-token")
	if err := os.WriteFile(s.config.CallbackTokenFile, []byte(old), 0600); err != nil {
		t.Fatal(err)
	}
	s.config.HeartbeatInterval = 5 * time.Millisecond
	s.done = make(chan struct{})
	defer close(s.done)
	s.callbackResumeC = make(chan struct{}, 1)
	s.startNodeHealthReporter()
	waitFor(t, s.controlPlaneCallbacksStopped, "expired identity must stop reporting")
	mux := http.NewServeMux()
	s.setupRoutes(mux)
	response := httptest.NewRecorder()
	mux.ServeHTTP(response, callbackRepairRequest(fx.nodeToken, fresh))
	if response.Code != http.StatusOK {
		t.Fatalf("repair status %d", response.Code)
	}
	if strings.Contains(response.Body.String(), fresh) {
		t.Fatal("repair response exposed credential")
	}
	select {
	case <-healthy:
	case <-time.After(time.Second):
		t.Fatal("management repair did not resume real heartbeat loop")
	}
	if s.controlPlaneCallbacksStopped() || requests.Load() < 2 {
		t.Fatal("node stayed silent")
	}
	saved, err := os.ReadFile(s.config.CallbackTokenFile)
	if err != nil || string(saved) != fresh {
		t.Fatal("repaired credential was not persisted")
	}
	info, _ := os.Stat(s.config.CallbackTokenFile)
	if info.Mode().Perm() != 0600 {
		t.Fatal("credential file is not private")
	}
}

func TestNodeCallbackRepairRefusesUntrustedCredentials(t *testing.T) {
	fx := newDiagnosticAuthFixture(t)
	defer fx.stop()
	s := fx.server
	old := repairCallbackToken(t, fx, diagnosticAuthNodeID, "original", time.Now().Add(-time.Hour))
	valid := repairCallbackToken(t, fx, diagnosticAuthNodeID, "original", time.Now().Add(time.Hour))
	s.callbackToken = old
	s.config.CallbackTokenFile = filepath.Join(t.TempDir(), "callback-token")
	if err := os.WriteFile(s.config.CallbackTokenFile, []byte(old), 0600); err != nil {
		t.Fatal(err)
	}
	s.callbacksTerminal.Store(true)
	for _, tc := range []struct{ name, management, replacement string }{
		{"no management", "", valid},
		{"workspace management", fx.workspaceMgmtA, valid},
		{"callback is not management", valid, valid},
		{"wrong node", fx.nodeToken, repairCallbackToken(t, fx, "other-node", "original", time.Now().Add(time.Hour))},
		{"expired", fx.nodeToken, old},
		{"generation mismatch", fx.nodeToken, repairCallbackToken(t, fx, diagnosticAuthNodeID, "different-runtime", time.Now().Add(time.Hour))},
		{"management is not callback", fx.nodeToken, fx.nodeToken},
		{"malformed", fx.nodeToken, "malformed-test-credential-never-echo"},
		{"workspace callback", fx.nodeToken, repairCallbackToken(t, fx, diagnosticAuthNodeID, "original", time.Now().Add(time.Hour), func(c *auth.Claims) { c.Scope = "workspace" })},
		{"wrong audience", fx.nodeToken, repairCallbackToken(t, fx, diagnosticAuthNodeID, "original", time.Now().Add(time.Hour), func(c *auth.Claims) { c.Audience = jwt.ClaimStrings{"node-management"} })},
		{"wrong issuer", fx.nodeToken, repairCallbackToken(t, fx, diagnosticAuthNodeID, "original", time.Now().Add(time.Hour), func(c *auth.Claims) { c.Issuer = "other-issuer" })},
		{"missing iat", fx.nodeToken, repairCallbackToken(t, fx, diagnosticAuthNodeID, "original", time.Now().Add(time.Hour), func(c *auth.Claims) { c.IssuedAt = nil })},
		{"future iat", fx.nodeToken, repairCallbackToken(t, fx, diagnosticAuthNodeID, "original", time.Now().Add(time.Hour), func(c *auth.Claims) { c.IssuedAt = jwt.NewNumericDate(time.Now().Add(time.Hour)) })},
		{"missing exp", fx.nodeToken, repairCallbackToken(t, fx, diagnosticAuthNodeID, "original", time.Now().Add(time.Hour), func(c *auth.Claims) { c.ExpiresAt = nil })},
	} {
		t.Run(tc.name, func(t *testing.T) {
			assertCallbackRepairRefused(t, s, tc.management, tc.replacement, old)
		})
	}
}

func assertCallbackRepairRefused(t *testing.T, s *Server, management, replacement, old string) {
	t.Helper()
	response := httptest.NewRecorder()
	s.handleRepairCallbacks(response, callbackRepairRequest(management, replacement))
	if response.Code < 400 {
		t.Fatalf("unsafe repair accepted: %d", response.Code)
	}
	if s.getCallbackToken() != old || !s.controlPlaneCallbacksStopped() {
		t.Fatal("rejected repair mutated state")
	}
	saved, _ := os.ReadFile(s.config.CallbackTokenFile)
	if string(saved) != old {
		t.Fatal("rejected credential persisted")
	}
	if strings.Contains(response.Body.String(), replacement) && replacement != "" {
		t.Fatal("response exposed rejected credential")
	}
}

func TestNodeCallbackRepairFencesAnIdenticalCredentialInFlight(t *testing.T) {
	for _, responseKind := range []string{"rejection", "refresh"} {
		t.Run(responseKind, func(t *testing.T) {
			testNodeRepairIdenticalCredentialCase(t, responseKind)
		})
	}
}

func testNodeRepairIdenticalCredentialCase(t *testing.T, responseKind string) {
	fx := newDiagnosticAuthFixture(t)
	defer fx.stop()
	s := fx.server
	token := repairCallbackToken(t, fx, diagnosticAuthNodeID, "same", time.Now().Add(time.Hour))
	staleRefresh := repairCallbackToken(t, fx, diagnosticAuthNodeID, "same", time.Now().Add(2*time.Hour))
	entered := make(chan struct{})
	release := make(chan struct{})
	healthy := make(chan struct{}, 1)
	var requests atomic.Int32
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := requests.Add(1)
		w.Header().Set("Content-Type", "application/json")
		if n == 1 {
			close(entered)
			<-release
			if responseKind == "rejection" {
				w.WriteHeader(403)
				_, _ = w.Write([]byte(samRejectionBody(403)))
			} else {
				_ = json.NewEncoder(w).Encode(heartbeatResponse{Status: "running", RefreshedToken: staleRefresh})
			}
			return
		}
		_, _ = w.Write([]byte(`{"status":"running","healthStatus":"healthy"}`))
		select {
		case healthy <- struct{}{}:
		default:
		}
	}))
	defer cp.Close()
	s.callbackToken = token
	s.config.CallbackToken = token
	s.config.CallbackTokenFile = filepath.Join(t.TempDir(), "callback-token")
	s.config.ControlPlaneURL = cp.URL
	s.config.HeartbeatInterval = 5 * time.Millisecond
	s.done = make(chan struct{})
	defer close(s.done)
	s.callbackResumeC = make(chan struct{}, 1)
	s.startNodeHealthReporter()
	<-entered
	result := httptest.NewRecorder()
	s.handleRepairCallbacks(result, callbackRepairRequest(fx.nodeToken, token))
	close(release)
	if result.Code != 200 {
		t.Fatalf("repair status %d", result.Code)
	}
	select {
	case <-healthy:
	case <-time.After(time.Second):
		t.Fatal("old response undid repair")
	}
	if s.getCallbackToken() != token || s.controlPlaneCallbacksStopped() {
		t.Fatal("stale response changed repaired identity")
	}
	saved, _ := os.ReadFile(s.config.CallbackTokenFile)
	if string(saved) != token {
		t.Fatal("stale response replaced durable identity")
	}
}

func TestNodeCallbackRepairWriteFailureDoesNotResume(t *testing.T) {
	fx := newDiagnosticAuthFixture(t)
	defer fx.stop()
	s := fx.server
	old := repairCallbackToken(t, fx, diagnosticAuthNodeID, "same", time.Now().Add(-time.Hour))
	fresh := repairCallbackToken(t, fx, diagnosticAuthNodeID, "same", time.Now().Add(time.Hour))
	s.callbackToken = old
	s.callbacksTerminal.Store(true)
	s.config.CallbackTokenFile = filepath.Join(t.TempDir(), "missing", "credential")
	result := httptest.NewRecorder()
	s.handleRepairCallbacks(result, callbackRepairRequest(fx.nodeToken, fresh))
	if result.Code != 500 || s.getCallbackToken() != old || !s.controlPlaneCallbacksStopped() {
		t.Fatal("failed durable write changed live identity")
	}
}

func TestNodeCallbackRepairRateLimitIsAtomicAndRollsOver(t *testing.T) {
	fx := newDiagnosticAuthFixture(t)
	defer fx.stop()
	s := fx.server
	token := repairCallbackToken(t, fx, diagnosticAuthNodeID, "same", time.Now().Add(time.Hour))
	s.callbackToken = token
	s.config.CallbackTokenFile = filepath.Join(t.TempDir(), "callback-token")
	s.config.NodeCallbackRepairMinInterval = time.Minute
	now := time.Now()
	s.nodeRepairNow = func() time.Time { return now }
	send := func() int {
		result := httptest.NewRecorder()
		s.handleRepairCallbacks(result, callbackRepairRequest(fx.nodeToken, token))
		return result.Code
	}
	if got := send(); got != 200 {
		t.Fatalf("initial repair status %d", got)
	}
	revision := s.callbackRevision
	if got := send(); got != 429 || s.callbackRevision != revision {
		t.Fatal("at-limit repair changed identity")
	}
	now = now.Add(time.Minute)
	if got := send(); got != 200 || s.callbackRevision != revision+1 {
		t.Fatal("repair did not resume after its rate window")
	}
}

func TestHeartbeatRefreshPersistsTheNodeCredential(t *testing.T) {
	fx := newDiagnosticAuthFixture(t)
	defer fx.stop()
	s := fx.server
	old := repairCallbackToken(t, fx, diagnosticAuthNodeID, "same", time.Now().Add(time.Hour))
	fresh := repairCallbackToken(t, fx, diagnosticAuthNodeID, "same", time.Now().Add(2*time.Hour))
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(heartbeatResponse{Status: "running", RefreshedToken: fresh})
	}))
	defer cp.Close()
	s.callbackToken = old
	s.config.ControlPlaneURL = cp.URL
	s.config.CallbackTokenFile = filepath.Join(t.TempDir(), "callback-token")
	if !s.sendNodeHeartbeat() {
		t.Fatal("heartbeat failed")
	}
	saved, err := os.ReadFile(s.config.CallbackTokenFile)
	if err != nil || string(saved) != fresh || s.getCallbackToken() != fresh {
		t.Fatal("heartbeat refresh was not durable")
	}
}
