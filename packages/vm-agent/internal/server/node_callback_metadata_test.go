package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/workspace/vm-agent/internal/auth"
)

func metadataFixture(t *testing.T) (diagnosticAuthFixture, string, string, int64) {
	t.Helper()
	fx := newDiagnosticAuthFixture(t)
	t.Cleanup(fx.stop)
	iat := time.Now().Add(-time.Minute).Unix()
	old := repairCallbackToken(t, fx, diagnosticAuthNodeID, "same-runtime", time.Now().Add(time.Hour), func(c *auth.Claims) { c.IssuedAt = jwt.NewNumericDate(time.Unix(iat, 0)) })
	fresh := repairCallbackToken(t, fx, diagnosticAuthNodeID, "same-runtime", time.Now().Add(2*time.Hour))
	fx.server.config.CallbackTokenFile = filepath.Join(t.TempDir(), "callback-token")
	fx.server.callbackToken = old
	fx.server.errorReporter = newTestErrorReporter()
	fx.server.sysInfoCollector = stubCollector(1, 20, 30)
	if err := os.WriteFile(fx.server.config.CallbackTokenFile, []byte(old), 0600); err != nil {
		t.Fatal(err)
	}
	return fx, old, fresh, iat
}

func TestSystemInfoCredentialTimestampsRequireNodeManagement(t *testing.T) {
	fx, old, fresh, iat := metadataFixture(t)
	mux := http.NewServeMux()
	fx.server.setupRoutes(mux)
	for _, credential := range []string{"", fx.workspaceMgmtA, fx.nodeToken} {
		r := httptest.NewRequest(http.MethodGet, "/system-info", nil)
		if credential != "" {
			r.Header.Set("Authorization", "Bearer "+credential)
		}
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, r)
		if credential != fx.nodeToken {
			assertCredentialMetadataDenied(t, w)
			continue
		}
		assertInitialCredentialMetadata(t, w, old, fx.server.config.CallbackTokenFile, iat)
	}
	w := httptest.NewRecorder()
	mux.ServeHTTP(w, callbackRepairRequest(fx.nodeToken, fresh))
	if w.Code != http.StatusOK {
		t.Fatalf("repair status %d", w.Code)
	}
	m := fx.server.nodeCallbackCredentialMetadata()
	if m.IssuedAt == nil || *m.IssuedAt <= iat || m.PersistedIssuedAt == nil || *m.PersistedIssuedAt != *m.IssuedAt {
		t.Fatal("repair timestamps did not show persisted replacement")
	}
	w = httptest.NewRecorder()
	mux.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/health", nil))
	if strings.Contains(w.Body.String(), "callbackCredential") {
		t.Fatal("public health exposed credential metadata")
	}
}

func TestCredentialTimestampsUnknownForMissingOrMalformedFile(t *testing.T) {
	fx, _, _, _ := metadataFixture(t)
	for _, data := range []string{"", "malformed"} {
		if err := os.WriteFile(fx.server.config.CallbackTokenFile, []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
		m := fx.server.nodeCallbackCredentialMetadata()
		if m.PersistedIssuedAt != nil || m.IssuedAt == nil {
			t.Fatal("unreadable persisted identity must be unknown, current identity remains observable")
		}
	}
	if err := os.Remove(fx.server.config.CallbackTokenFile); err != nil {
		t.Fatal(err)
	}
	if m := fx.server.nodeCallbackCredentialMetadata(); m.PersistedIssuedAt != nil {
		t.Fatal("missing file must be unknown")
	}
}

func TestCredentialMetadataSynchronizesWithHeartbeatRenewal(t *testing.T) {
	fx, _, fresh, iat := metadataFixture(t)
	s := fx.server
	var calls atomic.Int32
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(heartbeatResponse{Status: "running", RefreshedToken: fresh})
	}))
	defer cp.Close()
	s.config.ControlPlaneURL = cp.URL
	s.config.HeartbeatInterval = time.Millisecond
	s.done = make(chan struct{})
	s.callbackResumeC = make(chan struct{}, 1)
	s.startNodeHealthReporter()
	defer close(s.done)
	waitFor(t, func() bool { return calls.Load() >= 3 }, "heartbeat must actually renew")
	for range 100 {
		m := s.nodeCallbackCredentialMetadata()
		if m.IssuedAt == nil || *m.IssuedAt <= iat || m.PersistedIssuedAt == nil || *m.PersistedIssuedAt != *m.IssuedAt {
			t.Fatal("diagnostic snapshot split a persisted credential transition")
		}
	}
}

func TestCredentialMetadataWaitsForIdentityTransition(t *testing.T) {
	fx, _, _, _ := metadataFixture(t)
	s := fx.server
	s.nodeCallbackMu.Lock()
	started := make(chan struct{})
	returned := make(chan struct{})
	go func() { close(started); s.nodeCallbackCredentialMetadata(); close(returned) }()
	<-started
	select {
	case <-returned:
		s.nodeCallbackMu.Unlock()
		t.Fatal("metadata read bypassed identity transition lock")
	case <-time.After(20 * time.Millisecond):
	}
	s.nodeCallbackMu.Unlock()
	select {
	case <-returned:
	case <-time.After(time.Second):
		t.Fatal("metadata reader stayed blocked")
	}
}

func TestCredentialMetadataNonRegularFileIsUnknown(t *testing.T) {
	for _, kind := range []string{"directory", "symlink", "fifo"} {
		t.Run(kind, func(t *testing.T) {
			fx, old, _, _ := metadataFixture(t)
			path := fx.server.config.CallbackTokenFile
			if err := os.Remove(path); err != nil {
				t.Fatal(err)
			}
			var err error
			switch kind {
			case "directory":
				err = os.Mkdir(path, 0700)
			case "symlink":
				target := filepath.Join(t.TempDir(), "target")
				if err := os.WriteFile(target, []byte(old), 0600); err != nil {
					t.Fatal(err)
				}
				err = os.Symlink(target, path)
			case "fifo":
				err = syscall.Mkfifo(path, 0600)
			}
			if err != nil {
				t.Fatal(err)
			}
			result := make(chan nodeCallbackCredentialMetadata, 1)
			go func() { result <- fx.server.nodeCallbackCredentialMetadata() }()
			select {
			case m := <-result:
				if m.PersistedIssuedAt != nil || m.IssuedAt == nil {
					t.Fatal("nonregular path must be unknown without losing current identity")
				}
			case <-time.After(time.Second):
				t.Fatal("metadata read blocked on nonregular path")
			}
		})
	}
}

func assertCredentialMetadataDenied(t *testing.T, w *httptest.ResponseRecorder) {
	t.Helper()
	if w.Code != http.StatusUnauthorized && w.Code != http.StatusForbidden {
		t.Fatalf("unprivileged status %d", w.Code)
	}
	if strings.Contains(w.Body.String(), "callbackCredential") {
		t.Fatal("credential metadata leaked without node management auth")
	}
}

func assertInitialCredentialMetadata(t *testing.T, w *httptest.ResponseRecorder, old, path string, iat int64) {
	t.Helper()
	var info struct {
		CallbackCredential nodeCallbackCredentialMetadata `json:"callbackCredential"`
	}
	if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &info) != nil {
		t.Fatal("authenticated system info unavailable")
	}
	m := info.CallbackCredential
	if m.IssuedAt == nil || *m.IssuedAt != iat || m.ExpiresAt == nil || m.PersistedIssuedAt == nil || *m.PersistedIssuedAt != iat {
		t.Fatal("initial credential timestamps missing")
	}
	if strings.Contains(w.Body.String(), old) || strings.Contains(w.Body.String(), path) {
		t.Fatal("system info exposed credential or private path")
	}
}
