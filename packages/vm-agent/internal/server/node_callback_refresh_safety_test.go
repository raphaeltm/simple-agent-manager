package server

import (
	"encoding/json"
	"github.com/workspace/vm-agent/internal/auth"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestHeartbeatRefreshRejectsInvalidDurableIdentity(t *testing.T) {
	fx := newDiagnosticAuthFixture(t)
	defer fx.stop()
	s := fx.server
	old := repairCallbackToken(t, fx, diagnosticAuthNodeID, "same", time.Now().Add(time.Hour))
	s.callbackToken = old
	s.config.CallbackTokenFile = filepath.Join(t.TempDir(), "callback-token")
	if err := os.WriteFile(s.config.CallbackTokenFile, []byte(old), 0600); err != nil {
		t.Fatal(err)
	}
	for name, fresh := range map[string]string{
		"malformed":   "malformed-fixture",
		"wrong node":  repairCallbackToken(t, fx, "other-node", "same", time.Now().Add(time.Hour)),
		"wrong scope": repairCallbackToken(t, fx, diagnosticAuthNodeID, "same", time.Now().Add(time.Hour), func(c *auth.Claims) { c.Scope = "workspace" }),
		"expired":     repairCallbackToken(t, fx, diagnosticAuthNodeID, "same", time.Now().Add(-time.Hour)),
		"generation":  repairCallbackToken(t, fx, diagnosticAuthNodeID, "other", time.Now().Add(time.Hour)),
	} {
		t.Run(name, func(t *testing.T) {
			cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				_ = json.NewEncoder(w).Encode(heartbeatResponse{Status: "running", RefreshedToken: fresh})
			}))
			defer cp.Close()
			s.config.ControlPlaneURL = cp.URL
			if s.sendNodeHeartbeat() {
				t.Fatal("untrusted refresh accepted")
			}
			saved, err := os.ReadFile(s.config.CallbackTokenFile)
			if err != nil || string(saved) != old || s.getCallbackToken() != old || s.callbackRevision != 0 {
				t.Fatal("invalid refresh changed durable or live identity")
			}
		})
	}
}
