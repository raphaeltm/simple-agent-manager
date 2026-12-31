package acp

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/callbackretry"
)

// Credential retrieval precedes the local AI route. Exercise the real selection and
// saved-session restore paths with the Worker's response, including the supported
// switch used only by the disposable staging credential-fault stand-in.
func TestCredentialRetryBeforeLocalAIRoute(t *testing.T) {
	data, err := os.ReadFile("../../../../tests/fixtures/agent-key-sam-ai-proxy-v1.json")
	if err != nil {
		t.Fatal(err)
	}
	var answers map[string]json.RawMessage
	if err := json.Unmarshal(data, &answers); err != nil {
		t.Fatal(err)
	}
	for _, mode := range []struct {
		name           string
		route, httpMCP bool
	}{
		{"local AI route on", true, false},
		{"fault stand-in with HTTPS MCP", false, false},
		{"fault stand-in with HTTP MCP", false, true},
	} {
		for _, h := range aiHarnesses {
			for _, restore := range []bool{false, true} {
				operation := "first start"
				if restore {
					operation = "saved restore"
				}
				t.Run(mode.name+"/"+h.agentType+"/"+operation, func(t *testing.T) {
					f := newAIRouteFixture(t, func(c *SamToolsConfig) { c.AIRoute = mode.route })
					f.cp.agentKey = strings.ReplaceAll(string(answers[h.agentType]), "https://api.example.com", f.cp.URL)
					if !mode.route {
						standin := httptest.NewServer(f.cp.Config.Handler)
						t.Cleanup(standin.Close)
						f.host.config.ControlPlaneURL = standin.URL
						if mode.httpMCP {
							f.host.SetMcpServers([]McpServerEntry{{Name: SamMcpServerName, URL: standin.URL + "/mcp", Token: "fixture-sam-token"}})
						}
					}
					transport := f.cp.Client().Transport
					var calls atomic.Int32
					f.host.config.HTTPClient = &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
						if r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/agent-key") && calls.Add(1) <= 2 {
							return &http.Response{StatusCode: 503, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(`{"error":"controlled temporary outage"}`)), Request: r}, nil
						}
						return transport.RoundTrip(r)
					})}
					f.host.config.AgentCredentialRetry = callbackretry.Config{InitialDelay: time.Millisecond, MaxDelay: time.Millisecond, MaxElapsed: time.Second, MaxAttempts: 4}
					if restore {
						f.host.config.PreviousAcpSessionID = "saved-wake-session"
						f.host.config.PreviousAgentType = h.agentType
						err = f.host.RestoreAgent(context.Background(), h.agentType, "saved-wake-session")
					} else {
						_, err = f.host.SelectAgent(context.Background(), h.agentType)
					}
					if err != nil {
						t.Fatal(err)
					}
					if calls.Load() != 3 || f.host.Status() != HostReady {
						t.Fatalf("fetches=%d status=%s", calls.Load(), f.host.Status())
					}
					if restore {
						f.host.mu.RLock()
						sessionID := string(f.host.sessionID)
						f.host.mu.RUnlock()
						if sessionID != "saved-wake-session" {
							t.Fatalf("restored session=%q", sessionID)
						}
					}
					if mode.route {
						f.assertRouted(t, h)
						if strings.Contains(f.agentView(t), fixtureCallbackToken) {
							t.Fatal("local route exposed the workspace credential")
						}
					} else {
						startup := f.lastStartup(t).envVars
						if envValue(startup, h.baseEnv) != f.cp.URL+h.basePath || envValue(startup, h.keyEnv) != fixtureCallbackToken {
							t.Fatal("switch did not preserve the direct AI configuration")
						}
						direct := f.aiReports("direct")
						if len(direct) != 1 || direct[0].context["reason"] != aiRouteSwitchedOff {
							t.Fatal("missing switched_off lifecycle outcome")
						}
						if status, body := callAI(t, f.cp.Client(), f.cp.URL+h.basePath, h.callPath, fixtureCallbackToken); status != http.StatusOK || body != "model reply" {
							t.Fatal("direct AI request did not reach the model")
						}
					}
					if mode.httpMCP {
						if f.host.AgentUsesSamToolsProxy() {
							t.Fatal("HTTP MCP endpoint did not fall back")
						}
						f.assertFallbackReported(t, samToolsFallbackEndpointNotHTTPS)
					} else if !f.host.AgentUsesSamToolsProxy() {
						t.Fatal("HTTPS MCP endpoint lost its working local route")
					}
				})
			}
		}
	}
}
