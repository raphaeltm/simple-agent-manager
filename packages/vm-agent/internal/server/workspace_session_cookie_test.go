package server

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/workspace/vm-agent/internal/auth"
	"github.com/workspace/vm-agent/internal/config"
)

// The browser session cookie must be host-only and must not outlive the workspace token
// that created it. These tests drive the agent's real HTTP handler (router, auth gate and
// cookie writer), built by New() from a config whose control plane URL has a real base
// domain, which is the input the old code turned into Domain=.<base>.

const sessionCookieTestWorkspace = "ws-cookie"

func newSessionCookieTestServer(t *testing.T, sessionTTL time.Duration) (http.Handler, *rsa.PrivateKey) {
	t.Helper()

	privateKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("generate RSA key: %v", err)
	}
	jwks := buildWorkspaceCreateJWKS(privateKey.Public().(*rsa.PublicKey))
	jwksServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(jwks)
	}))
	t.Cleanup(jwksServer.Close)

	dir := t.TempDir()
	srv, err := New(&config.Config{
		NodeID:                   "node-cookie",
		ControlPlaneURL:          "https://api.example.com",
		JWKSEndpoint:             jwksServer.URL,
		JWTIssuer:                "test-issuer",
		JWTAudience:              "workspace-terminal",
		CookieName:               "vm_session",
		CookieSecure:             true,
		SessionTTL:               sessionTTL,
		SessionCleanupInterval:   time.Hour,
		SessionMaxCount:          10,
		WorkspaceDir:             dir,
		PersistenceDBPath:        filepath.Join(dir, "persistence.db"),
		ErrorReportDBPath:        filepath.Join(dir, "errors.db"),
		ErrorReportSpoolDir:      filepath.Join(dir, "error-spool"),
		EventStoreDBPath:         filepath.Join(dir, "events.db"),
		MetricsDBPath:            filepath.Join(dir, "metrics.db"),
		MetricsInterval:          time.Hour,
		HTTPCallbackTimeout:      time.Second,
		WorkspaceBuildQueueDepth: 1,
	})
	if err != nil {
		t.Fatalf("New returned error: %v", err)
	}
	t.Cleanup(func() {
		if srv.resourceMonitor != nil {
			_ = srv.resourceMonitor.Close()
		}
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		_ = srv.Stop(ctx)
	})
	return srv.httpServer.Handler, privateKey
}

func signBrowserWorkspaceToken(t *testing.T, key *rsa.PrivateKey, expiresAt time.Time) string {
	t.Helper()
	token := jwt.NewWithClaims(jwt.SigningMethodRS256, auth.Claims{
		RegisteredClaims: jwt.RegisteredClaims{
			Issuer:    "test-issuer",
			Subject:   "user-cookie",
			Audience:  jwt.ClaimStrings{"workspace-terminal"},
			ExpiresAt: jwt.NewNumericDate(expiresAt),
			IssuedAt:  jwt.NewNumericDate(time.Now()),
		},
		Workspace: sessionCookieTestWorkspace,
	})
	token.Header["kid"] = "test-key-1"
	signed, err := token.SignedString(key)
	if err != nil {
		t.Fatalf("sign token: %v", err)
	}
	return signed
}

// browserRequest is a workspace route as the Worker forwards it: routing headers set,
// optional ?token=, optional cookies.
func browserRequest(token string, cookies []*http.Cookie) *http.Request {
	target := "/workspaces/" + sessionCookieTestWorkspace + "/agent-sessions"
	if token != "" {
		target += "?token=" + token
	}
	req := httptest.NewRequest(http.MethodGet, target, nil)
	req.Header.Set("X-SAM-Workspace-Id", sessionCookieTestWorkspace)
	req.Header.Set("X-SAM-Node-Id", "node-cookie")
	for _, c := range cookies {
		req.AddCookie(c)
	}
	return req
}

func serve(handler http.Handler, req *http.Request) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	return rec
}

func TestWorkspaceSessionCookiesAreHostOnly(t *testing.T) {
	handler, key := newSessionCookieTestServer(t, 24*time.Hour)
	tokenExpiry := time.Now().Add(time.Hour)

	rec := serve(handler, browserRequest(signBrowserWorkspaceToken(t, key, tokenExpiry), nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("token request: status %d, body %s", rec.Code, rec.Body.String())
	}

	raw := rec.Result().Header.Values("Set-Cookie")
	if len(raw) != 2 {
		t.Fatalf("expected the workspace and legacy session cookies, got %d Set-Cookie headers", len(raw))
	}
	names := map[string]bool{}
	for _, header := range raw {
		if strings.Contains(strings.ToLower(header), "domain=") {
			t.Errorf("session cookie must be host-only (no Domain attribute): %s", redactCookieValue(header))
		}
	}
	for _, c := range rec.Result().Cookies() {
		names[c.Name] = true
		if c.SameSite != http.SameSiteStrictMode {
			t.Errorf("cookie %s: SameSite = %v, want Strict", c.Name, c.SameSite)
		}
		if !c.HttpOnly || !c.Secure {
			t.Errorf("cookie %s: HttpOnly=%v Secure=%v, want both", c.Name, c.HttpOnly, c.Secure)
		}
		if c.Path != "/" {
			t.Errorf("cookie %s: Path = %q, want /", c.Name, c.Path)
		}
	}
	if !names["vm_session_"+sessionCookieTestWorkspace] || !names["vm_session"] {
		t.Fatalf("expected both cookie names, got %v", names)
	}
}

func TestWorkspaceSessionEndsWithItsTokenAndAFreshTokenReproves(t *testing.T) {
	handler, key := newSessionCookieTestServer(t, 24*time.Hour)
	// JWT expiry has one-second resolution; four seconds leaves the pre-expiry requests room on a
	// loaded -race runner.
	tokenExpiry := time.Now().Add(4 * time.Second).Truncate(time.Second)

	rec := serve(handler, browserRequest(signBrowserWorkspaceToken(t, key, tokenExpiry), nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("token request: status %d", rec.Code)
	}
	cookies := rec.Result().Cookies()
	for _, c := range cookies {
		if c.Expires.After(tokenExpiry) {
			t.Fatalf("cookie %s expires %s, after its token (%s); SESSION_TTL is 24h", c.Name, c.Expires, tokenExpiry)
		}
	}

	// While the token is current, the cookie alone is enough (liveness control).
	if rec := serve(handler, browserRequest("", cookies)); rec.Code != http.StatusOK {
		t.Fatalf("cookie before token expiry: status %d, want 200", rec.Code)
	}

	time.Sleep(time.Until(tokenExpiry) + 1100*time.Millisecond)

	// After the token's expiry the session is gone, even though SESSION_TTL is 24 hours.
	if rec := serve(handler, browserRequest("", cookies)); rec.Code != http.StatusUnauthorized {
		t.Fatalf("cookie after token expiry: status %d, want 401", rec.Code)
	}

	// The browser proves itself again with the fresh token the web app already sends.
	fresh := serve(handler, browserRequest(signBrowserWorkspaceToken(t, key, time.Now().Add(time.Hour)), cookies))
	if fresh.Code != http.StatusOK {
		t.Fatalf("fresh token with stale cookie: status %d, want 200", fresh.Code)
	}
	if len(fresh.Result().Cookies()) != 2 {
		t.Fatalf("fresh token should start a new session with new cookies, got %d", len(fresh.Result().Cookies()))
	}
	if rec := serve(handler, browserRequest("", fresh.Result().Cookies())); rec.Code != http.StatusOK {
		t.Fatalf("new session cookie: status %d, want 200", rec.Code)
	}
}

func redactCookieValue(header string) string {
	name, rest, ok := strings.Cut(header, "=")
	if !ok {
		return "<unparseable>"
	}
	_, attrs, _ := strings.Cut(rest, ";")
	return name + "=<redacted>;" + attrs
}
