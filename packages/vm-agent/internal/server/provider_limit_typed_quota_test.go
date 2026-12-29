package server

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/config"
)

// Every case is an ACP response to the real SessionHost Prompt RPC, not an
// already-classified completion. The callback must keep only safe recovery data.
func TestTypedQuotaProductionHostControls(t *testing.T) {
	now := time.Date(2026, 8, 14, 5, 0, 0, 0, time.UTC)
	for _, tc := range []struct{ name, wire, reason string }{
		{"transient internal", `{"code":-32603,"message":"Internal error","data":{"errorKind":"rate_limit"}}`, "provider_overloaded"},
		{"transient typed", `{"code":-32003,"message":"Quota exceeded","data":{"errorKind":"rate_limit"}}`, "provider_overloaded"},
		{"auth", `{"code":-32003,"message":"Quota exceeded","data":{"errorKind":"authentication_failed","resetsAt":"2026-08-14T06:00:00Z"}}`, "model_provider_credential_rejected"},
		{"auth overrides quota", `{"code":-32003,"message":"Quota exceeded","data":{"errorKind":"rate_limit","codexErrorInfo":"unauthorized","resetsAt":"2026-08-14T06:00:00Z"}}`, "model_provider_credential_rejected"},
		{"SAM daily", `{"code":-32003,"message":"API Error: 429 Daily token budget exceeded","data":{"errorKind":"rate_limit","resetsAt":"2026-08-14T06:00:00Z"}}`, "sam_ai_usage_limit_reached"},
		{"SAM monthly", `{"code":-32003,"message":"API Error: 429 Monthly cost cap exceeded","data":{"errorKind":"rate_limit","resetsAt":"2026-08-14T06:00:00Z"}}`, "sam_ai_usage_limit_reached"},
		{"unrelated code", `{"code":-32000,"message":"You've hit your usage limit","data":{"errorKind":"rate_limit","resetsAt":"2026-08-14T06:00:00Z"}}`, "agent_prompt_failed"},
		{"untyped quota", `{"code":-32003,"message":"You've hit your usage limit","data":{"resetsAt":"2026-08-14T06:00:00Z"}}`, "agent_prompt_failed"},
		{"copied tool", `{"code":-32003,"message":"MCP tool said You've hit your usage limit sk-synthetic-canary","data":{"errorKind":"rate_limit"}}`, "provider_overloaded"},
		{"nested metadata", `{"code":-32003,"message":"Quota exceeded","data":{"errorKind":"rate_limit","metadata":{"message":"You've hit your usage limit sk-synthetic-canary","resetsAt":"2026-08-14T06:00:00Z"}}}`, "provider_overloaded"},
		{"nested message", `{"code":-32003,"message":"Internal error","data":{"errorKind":"rate_limit","message":"You've hit your usage limit sk-synthetic-canary"}}`, "provider_overloaded"},
		{"nested reset", `{"code":-32003,"message":"Quota exceeded","data":{"errorKind":"rate_limit","rateLimit":{"message":"You've hit your usage limit","resetsAt":1786687200}}}`, "provider_overloaded"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			body := runProviderWireThroughProductionHost(t, tc.name, json.RawMessage(tc.wire), now, config.TaskModeTask)
			if body["toStatus"] != "failed" || body["errorMessage"] != tc.reason {
				t.Fatalf("callback=%v, want reason=%s", body, tc.reason)
			}
			if body["providerLimitResetsAt"] != nil || body["providerLimitAgentSessionId"] != "agent-1" || body["providerLimitCredentialGeneration"] != float64(1) || body["providerLimitPromptAttemptId"] != float64(1) {
				t.Fatalf("unexpected reset or missing accepted identity: %v", body)
			}
			encoded, _ := json.Marshal(body)
			if strings.Contains(string(encoded), "sk-synthetic-canary") {
				t.Fatal("provider detail leaked into callback")
			}
		})
	}
}
