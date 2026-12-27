package messagereport

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/workspace/vm-agent/internal/config"
)

func TestDoPostReturnsBoundedResponseBody(t *testing.T) {
	t.Parallel()

	cfg := DefaultConfig()
	cfg.ResponseMaxBytes = 64
	longBody := strings.Repeat("x", cfg.ResponseMaxBytes+128)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusForbidden)
		_, _ = w.Write([]byte(longBody))
	}))
	t.Cleanup(server.Close)

	reporter := &Reporter{client: config.NewControlPlaneClient(0), cfg: cfg}
	answer, err := reporter.doPost(server.URL, "token", []byte(`{"messages":[]}`))
	if err != nil {
		t.Fatalf("doPost returned error: %v", err)
	}
	if answer.status != http.StatusForbidden {
		t.Fatalf("status = %d, want 403", answer.status)
	}
	if len(answer.body) != cfg.ResponseMaxBytes {
		t.Fatalf("response body length = %d, want %d", len(answer.body), cfg.ResponseMaxBytes)
	}
	if answer.samRefusal {
		t.Fatal("an overlong, non-JSON 403 was taken as SAM's refusal")
	}
}
