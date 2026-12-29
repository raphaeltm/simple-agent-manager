package samtools

import (
	"bytes"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// The renewal path's last segment admits the caller, so no refusal or failure on that path may
// show it, in the answer or in the log. Each case that logs has its log checked as a control.
func TestRenewalSegmentIsNeverShown(t *testing.T) {
	const presented = "fixture-presented-segment"
	down := httptest.NewTLSServer(http.NotFoundHandler())
	downTransport := down.Client().Transport
	down.Close()
	for _, tc := range []struct {
		name, method, segment string
		refresh               Upstream
		transport             http.RoundTripper
		want                  int
		logs                  bool
	}{
		{name: "another chat's segment", method: "POST", segment: presented, want: http.StatusUnauthorized},
		{name: "GET at the chat's segment", method: "GET", segment: testChatSegment, want: http.StatusNotFound},
		{name: "no renewal for the chat", method: "POST", segment: testChatSegment, want: http.StatusServiceUnavailable,
			refresh: func() (string, string, bool) { return "", "", false }},
		{name: "an unusable renewal address", method: "POST", segment: testChatSegment, want: http.StatusServiceUnavailable, logs: true,
			refresh: func() (string, string, bool) {
				return "http://api.example.test/api/auth/codex-refresh", testAIToken, true
			}},
		{name: "SAM not answering", method: "POST", segment: testChatSegment, want: http.StatusBadGateway, logs: true,
			transport: downTransport,
			refresh:   func() (string, string, bool) { return down.URL + "/api/auth/codex-refresh", testAIToken, true }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var logged bytes.Buffer
			logger := slog.New(slog.NewTextHandler(&logged, &slog.HandlerOptions{Level: slog.LevelDebug}))
			cp := newFakeControlPlane(t, nil)
			cfg := Config{Transport: cp.Client().Transport, Logger: logger, ReadHeaderTimeout: 5 * time.Second}
			if tc.transport != nil {
				cfg.Transport = tc.transport
			}
			cfg.CodexRefresh = func() (string, string, bool) { return cp.URL + "/api/auth/codex-refresh", testAIToken, true }
			if tc.refresh != nil {
				cfg.CodexRefresh = tc.refresh
			}
			cfg.AIAdmit = func(r *http.Request) error {
				if segment, _ := strings.CutPrefix(r.URL.Path, CodexRefreshPath+"/"); segment != testChatSegment {
					return errors.New("wrong segment")
				}
				return nil
			}
			proxy, err := Open(cfg, ContainerNamespace{}, func() (string, string, bool) { return "", "", false })
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = proxy.Close() })
			res, body := do(t, tc.method, proxy.CodexRefreshURLAt(tc.segment), nil, nil)
			if res.StatusCode != tc.want || len(cp.seen()) != 0 {
				t.Fatalf("status = %d, want %d; reached SAM: %d", res.StatusCode, tc.want, len(cp.seen()))
			}
			if tc.logs && logged.Len() == 0 {
				t.Fatal("control: the failure was not logged")
			}
			shown := body + logged.String() + strings.Join(headerValues(res.Header), " ")
			if strings.Contains(shown, tc.segment) || strings.Contains(shown, CodexRefreshPath+"/") {
				t.Fatal("the renewal path or its segment is in the answer or the log")
			}
		})
	}
}

func headerValues(h http.Header) []string {
	var all []string
	for _, values := range h {
		all = append(all, values...)
	}
	return all
}
