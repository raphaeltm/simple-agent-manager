package auth

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

func newTestSessionManager() *SessionManager {
	return NewSessionManagerWithConfig(SessionManagerConfig{
		CookieName:      "vm_session",
		Secure:          false,
		TTL:             1 * time.Hour,
		CleanupInterval: 1 * time.Hour, // long interval so cleanup doesn't interfere
		MaxSessions:     100,
	})
}

func TestWorkspaceCookieName(t *testing.T) {
	sm := newTestSessionManager()
	defer sm.Stop()

	name := sm.workspaceCookieName("ws-abc123")
	if name != "vm_session_ws-abc123" {
		t.Errorf("expected vm_session_ws-abc123, got %s", name)
	}
}

func TestGetSessionForWorkspace_ScopedCookie(t *testing.T) {
	sm := newTestSessionManager()
	defer sm.Stop()

	claims := &Claims{Workspace: "ws-AAA"}
	sessionA, err := sm.CreateSession(claims)
	if err != nil {
		t.Fatal(err)
	}

	claimsB := &Claims{Workspace: "ws-BBB"}
	sessionB, err := sm.CreateSession(claimsB)
	if err != nil {
		t.Fatal(err)
	}

	// Simulate a request with workspace-scoped cookie for ws-AAA
	req := httptest.NewRequest("GET", "/test", nil)
	req.AddCookie(&http.Cookie{Name: sm.workspaceCookieName("ws-AAA"), Value: sessionA.ID})
	// Also add legacy cookie pointing to ws-BBB (simulating the collision)
	req.AddCookie(&http.Cookie{Name: "vm_session", Value: sessionB.ID})

	// When looking for ws-AAA, should find the scoped cookie
	got := sm.GetSessionForWorkspace(req, "ws-AAA")
	if got == nil {
		t.Fatal("expected session for ws-AAA")
	}
	if got.ID != sessionA.ID {
		t.Errorf("expected session %s, got %s", sessionA.ID, got.ID)
	}

	// When looking for ws-BBB, should fall back to legacy cookie
	got = sm.GetSessionForWorkspace(req, "ws-BBB")
	if got == nil {
		t.Fatal("expected session for ws-BBB from legacy cookie")
	}
	if got.ID != sessionB.ID {
		t.Errorf("expected session %s, got %s", sessionB.ID, got.ID)
	}
}

func TestGetSessionForWorkspace_BothScopedCookies(t *testing.T) {
	sm := newTestSessionManager()
	defer sm.Stop()

	claimsA := &Claims{Workspace: "ws-AAA"}
	sessionA, _ := sm.CreateSession(claimsA)

	claimsB := &Claims{Workspace: "ws-BBB"}
	sessionB, _ := sm.CreateSession(claimsB)

	// Request has scoped cookies for both workspaces
	req := httptest.NewRequest("GET", "/test", nil)
	req.AddCookie(&http.Cookie{Name: sm.workspaceCookieName("ws-AAA"), Value: sessionA.ID})
	req.AddCookie(&http.Cookie{Name: sm.workspaceCookieName("ws-BBB"), Value: sessionB.ID})

	// Each workspace should find its own scoped cookie
	gotA := sm.GetSessionForWorkspace(req, "ws-AAA")
	if gotA == nil || gotA.ID != sessionA.ID {
		t.Error("expected to find scoped session for ws-AAA")
	}

	gotB := sm.GetSessionForWorkspace(req, "ws-BBB")
	if gotB == nil || gotB.ID != sessionB.ID {
		t.Error("expected to find scoped session for ws-BBB")
	}
}

func TestSetCookieForWorkspace_SetsBothCookies(t *testing.T) {
	sm := newTestSessionManager()
	defer sm.Stop()

	claims := &Claims{Workspace: "ws-AAA"}
	session, _ := sm.CreateSession(claims)

	recorder := httptest.NewRecorder()
	sm.SetCookieForWorkspace(recorder, session, "ws-AAA")

	cookies := recorder.Result().Cookies()
	names := make(map[string]bool)
	for _, c := range cookies {
		names[c.Name] = true
	}

	if !names["vm_session_ws-AAA"] {
		t.Error("expected workspace-scoped cookie vm_session_ws-AAA")
	}
	if !names["vm_session"] {
		t.Error("expected legacy cookie vm_session")
	}
}

func TestClearCookieForWorkspace(t *testing.T) {
	sm := newTestSessionManager()
	defer sm.Stop()

	recorder := httptest.NewRecorder()
	sm.ClearCookieForWorkspace(recorder, "ws-AAA")

	cookies := recorder.Result().Cookies()
	names := make(map[string]bool)
	for _, c := range cookies {
		names[c.Name] = true
		if c.Value != "" {
			t.Errorf("expected empty value for cleared cookie %s", c.Name)
		}
	}

	if !names["vm_session_ws-AAA"] {
		t.Error("expected workspace-scoped cookie to be cleared")
	}
	if !names["vm_session"] {
		t.Error("expected legacy cookie to be cleared")
	}
}

func TestGetSessionForWorkspace_NoWorkspaceID(t *testing.T) {
	sm := newTestSessionManager()
	defer sm.Stop()

	claims := &Claims{Workspace: "ws-AAA"}
	session, _ := sm.CreateSession(claims)

	req := httptest.NewRequest("GET", "/test", nil)
	req.AddCookie(&http.Cookie{Name: "vm_session", Value: session.ID})

	// With empty workspaceID, should fall back to legacy cookie
	got := sm.GetSessionForWorkspace(req, "")
	if got == nil || got.ID != session.ID {
		t.Error("expected to find session via legacy cookie when workspaceID is empty")
	}
}

func TestGetSessionForWorkspace_ExpiredScopedCookie(t *testing.T) {
	sm := newTestSessionManager()
	defer sm.Stop()

	claims := &Claims{Workspace: "ws-AAA"}
	session, _ := sm.CreateSession(claims)
	// Expire the session
	session.ExpiresAt = time.Now().Add(-1 * time.Hour)

	claimsLegacy := &Claims{Workspace: "ws-AAA"}
	legacySession, _ := sm.CreateSession(claimsLegacy)

	req := httptest.NewRequest("GET", "/test", nil)
	req.AddCookie(&http.Cookie{Name: sm.workspaceCookieName("ws-AAA"), Value: session.ID})
	req.AddCookie(&http.Cookie{Name: "vm_session", Value: legacySession.ID})

	// Scoped cookie session is expired, should fall back to legacy
	got := sm.GetSessionForWorkspace(req, "ws-AAA")
	if got == nil || got.ID != legacySession.ID {
		t.Error("expected to fall back to legacy cookie when scoped session is expired")
	}
}

func TestSessionManagerStopIsIdempotent(t *testing.T) {
	sm := newTestSessionManager()

	sm.Stop()
	sm.Stop()
}

func TestSessionManagerStopIsSafeUnderConcurrentCalls(t *testing.T) {
	sm := newTestSessionManager()

	const callers = 16
	done := make(chan struct{}, callers)
	for i := 0; i < callers; i++ {
		go func() {
			sm.Stop()
			done <- struct{}{}
		}()
	}

	for i := 0; i < callers; i++ {
		select {
		case <-done:
		case <-time.After(2 * time.Second):
			t.Fatal("concurrent Stop calls did not return")
		}
	}
}

func TestSessionManagerStopWaitsForCleanupExit(t *testing.T) {
	sm := newTestSessionManager()

	sm.Stop()

	select {
	case <-sm.cleanupDone:
	default:
		t.Fatal("Stop returned before cleanup goroutine exited")
	}
}

func TestCreateSession_CappedBySessionNotAfter(t *testing.T) {
	sm := newTestSessionManager() // TTL 1h
	defer sm.Stop()

	notAfter := time.Now().Add(10 * time.Minute).Unix()
	capped, err := sm.CreateSession(&Claims{Workspace: "ws-AAA", SessionNotAfter: notAfter})
	if err != nil {
		t.Fatal(err)
	}
	if got := capped.ExpiresAt.Unix(); got != notAfter {
		t.Fatalf("capped session expires at %d, want the token's sessionNotAfter %d", got, notAfter)
	}
	rec := httptest.NewRecorder()
	sm.SetCookieForWorkspace(rec, capped, "ws-AAA")
	for _, cookie := range rec.Result().Cookies() {
		if cookie.Expires.Unix() != notAfter {
			t.Fatalf("cookie %s expires at %v, want %d", cookie.Name, cookie.Expires, notAfter)
		}
	}

	// Control: a token without the claim keeps the configured TTL.
	ordinary, err := sm.CreateSession(&Claims{Workspace: "ws-AAA"})
	if err != nil {
		t.Fatal(err)
	}
	if ordinary.ExpiresAt.Before(time.Now().Add(59 * time.Minute)) {
		t.Fatalf("ordinary session expires at %v, want about an hour from now", ordinary.ExpiresAt)
	}

	// A cap later than the TTL does not extend the session.
	late, err := sm.CreateSession(&Claims{Workspace: "ws-AAA", SessionNotAfter: time.Now().Add(48 * time.Hour).Unix()})
	if err != nil {
		t.Fatal(err)
	}
	if late.ExpiresAt.After(time.Now().Add(time.Hour + time.Minute)) {
		t.Fatalf("a later cap extended the session to %v", late.ExpiresAt)
	}
}

func TestGetSession_RefusesSessionPastSessionNotAfter(t *testing.T) {
	sm := newTestSessionManager()
	defer sm.Stop()

	session, err := sm.CreateSession(&Claims{Workspace: "ws-AAA", SessionNotAfter: time.Now().Add(-time.Second).Unix()})
	if err != nil {
		t.Fatal(err)
	}
	if sm.GetSession(session.ID) != nil {
		t.Fatal("a session past its sessionNotAfter must not be returned")
	}
}

func TestSessionExpiry_FollowsTheToken(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	ttl := 24 * time.Hour
	at := func(d time.Duration) *jwt.NumericDate { return jwt.NewNumericDate(now.Add(d)) }

	cases := []struct {
		name   string
		claims *Claims
		want   time.Time
	}{
		{"token expiry before ttl caps the session", &Claims{RegisteredClaims: jwt.RegisteredClaims{ExpiresAt: at(time.Hour)}}, now.Add(time.Hour)},
		{"token expiry after ttl leaves the ttl ceiling", &Claims{RegisteredClaims: jwt.RegisteredClaims{ExpiresAt: at(48 * time.Hour)}}, now.Add(ttl)},
		{"token without expiry falls back to the ttl", &Claims{}, now.Add(ttl)},
		{"nil claims fall back to the ttl", nil, now.Add(ttl)},
		{"sessionNotAfter earlier than token expiry wins", &Claims{RegisteredClaims: jwt.RegisteredClaims{ExpiresAt: at(time.Hour)}, SessionNotAfter: now.Add(30 * time.Minute).Unix()}, now.Add(30 * time.Minute)},
		{"token expiry earlier than sessionNotAfter wins", &Claims{RegisteredClaims: jwt.RegisteredClaims{ExpiresAt: at(time.Hour)}, SessionNotAfter: now.Add(2 * time.Hour).Unix()}, now.Add(time.Hour)},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := sessionExpiry(now, ttl, tc.claims); !got.Equal(tc.want) {
				t.Fatalf("sessionExpiry = %s, want %s", got, tc.want)
			}
		})
	}
}
