package server

import (
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/config"
)

type nodeHeartbeatResponseCase struct {
	name, contentType, body string
	terminal                bool
}

// Exercise the ticker that actually owns heartbeat delivery, not a direct call
// to the classifier. Both responses use 403: only SAM's rejection may stop it.
func TestNodeHeartbeatLoopDistinguishesChallengeFromSAM(t *testing.T) {
	for _, tc := range []nodeHeartbeatResponseCase{
		{"cloudflare challenge", "text/html", `<html><title>Just a moment...</title></html>`, false},
		{"SAM rejection", "application/json; charset=UTF-8", `{"error":"FORBIDDEN","message":"Insufficient token scope"}`, true},
		{"unrelated JSON", "application/json", `{"error":"denied","message":"edge rejection"}`, false},
		{"wrong status code contract", "application/json", `{"error":"GONE","message":"resource is gone"}`, false},
		{"missing message", "application/json", `{"error":"FORBIDDEN"}`, false},
		{"malformed JSON", "application/json", `{"error":"FORBIDDEN","message":`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			runNodeHeartbeatResponseCase(t, tc)
		})
	}
}

func runNodeHeartbeatResponseCase(t *testing.T, tc nodeHeartbeatResponseCase) {
	t.Helper()
	var requests atomic.Int32
	recovered := make(chan struct{}, 1)
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if requests.Add(1) == 1 {
			w.Header().Set("Content-Type", tc.contentType)
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(tc.body))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"status":"running","healthStatus":"healthy"}`))
		select {
		case recovered <- struct{}{}:
		default:
		}
	}))
	defer cp.Close()
	s := &Server{config: &config.Config{ControlPlaneURL: cp.URL, NodeID: "node-1", CallbackToken: "fixture", HeartbeatInterval: 5 * time.Millisecond}, callbackToken: "fixture", errorReporter: newTestErrorReporter(), done: make(chan struct{})}
	defer close(s.done)
	s.startNodeHealthReporter()
	if tc.terminal {
		waitFor(t, s.controlPlaneCallbacksStopped, "SAM rejection must latch")
		time.Sleep(40 * time.Millisecond)
		if got := requests.Load(); got != 1 {
			t.Fatalf("revoked identity retried: %d requests", got)
		}
	} else {
		select {
		case <-recovered:
		case <-time.After(time.Second):
			t.Fatal("heartbeat loop never recovered after non-SAM 403")
		}
		if s.controlPlaneCallbacksStopped() {
			t.Fatal("intermediary response disowned the node")
		}
	}
}

func samRejectionBody(status int) string {
	code := map[int]string{401: "UNAUTHORIZED", 403: "FORBIDDEN", 404: "NOT_FOUND", 410: "GONE"}[status]
	return `{"error":"` + code + `","message":"callback resource rejected"}`
}

func TestNodeReadyRetriesChallengeWithinBudget(t *testing.T) {
	for _, terminal := range []bool{false, true} {
		t.Run(map[bool]string{false: "challenge recovers", true: "SAM stops"}[terminal], func(t *testing.T) {
			var requests atomic.Int32
			cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				n := requests.Add(1)
				if n == 1 {
					writeReadyRejectionFixture(w, terminal)
					return
				}
				w.WriteHeader(204)
			}))
			defer cp.Close()
			s := &Server{config: &config.Config{ControlPlaneURL: cp.URL, NodeID: "node-1", NodeReadyRetryInitial: time.Millisecond, NodeReadyMaxAttempts: 3}, callbackToken: "fixture", done: make(chan struct{})}
			s.SendNodeReady()
			want := int32(2)
			if terminal {
				want = 1
			}
			if requests.Load() != want || s.controlPlaneCallbacksStopped() != terminal {
				t.Fatal("wrong ready response classification or retry count")
			}
		})
	}
}

func TestNodeHeartbeatLoopBacksOffAndCapsDelay(t *testing.T) {
	calls := make(chan time.Time, 8)
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls <- time.Now()
		w.Header().Set("Content-Type", "text/html")
		w.WriteHeader(403)
	}))
	defer cp.Close()
	s := &Server{config: &config.Config{ControlPlaneURL: cp.URL, NodeID: "node-1", HeartbeatInterval: 5 * time.Millisecond, NodeCallbackRetryMax: 20 * time.Millisecond}, callbackToken: "fixture", done: make(chan struct{})}
	defer close(s.done)
	s.startNodeHealthReporter()
	var previous time.Time
	for i := 0; i < 4; i++ {
		select {
		case at := <-calls:
			if i > 0 {
				minimum := 10 * time.Millisecond
				if i > 1 {
					minimum = 20 * time.Millisecond
				}
				if at.Sub(previous) < minimum {
					t.Fatal("heartbeat loop did not back off")
				}
			}
			previous = at
		case <-time.After(time.Second):
			t.Fatal("heartbeat retries stopped instead of remaining bounded")
		}
	}
	if nextNodeCallbackDelay(20*time.Millisecond, 20*time.Millisecond) != 20*time.Millisecond {
		t.Fatal("backoff exceeded cap")
	}
}

func writeReadyRejectionFixture(w http.ResponseWriter, terminal bool) {
	contentType, body := "text/html", "<html>Just a moment</html>"
	if terminal {
		contentType, body = "application/json", samRejectionBody(403)
	}
	w.Header().Set("Content-Type", contentType)
	w.WriteHeader(403)
	_, _ = w.Write([]byte(body))
}
