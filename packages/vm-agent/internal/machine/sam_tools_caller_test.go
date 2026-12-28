package machine

import (
	"net/http"
	"strings"
	"testing"
)

// On a Mac every account's processes can reach the loopback. The packet filter keeps a chat's port
// to its account; the listener also refuses a call that does not present that chat's own stand-in,
// and records why, so a call that gets past the filter still is not served.
func TestAMacListenerServesOnlyTheChatsOwnStandIn(t *testing.T) {
	r, upstream := macToolsRig(t)
	_, first := r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(upstream.URL+"/mcp"))
	_, second := r.deliver(t, "/workspaces/WS1/agent-sessions", withSamToken(sessionBodyFor("S2", upstream.URL+"/mcp"), "token-of-the-second-chat"))
	entry, other := samEntry(t, first), samEntry(t, second)
	url := entry["url"].(string)
	calls := upstream.count()
	for name, presented := range map[string]string{
		"none":             "",
		"empty bearer":     "Bearer ",
		"another scheme":   "Basic " + entry["token"].(string),
		"another chat's":   "Bearer " + other["token"].(string),
		"a made-up one":    "Bearer " + standInPrefix + "made-up",
		"the chat's token": "Bearer " + realToken,
		"a longer one":     "Bearer " + entry["token"].(string) + "x",
	} {
		if status := callListener(t, url, presented); status != http.StatusUnauthorized {
			t.Errorf("%s: status %d, want 401", name, status)
		}
	}
	if upstream.count() != calls {
		t.Fatal("a refused call reached SAM")
	}
	for reason, want := range map[string]string{
		"sam_tools_caller_no_stand_in:S1":    "presents no stand-in",
		"sam_tools_caller_wrong_stand_in:S1": "is not this chat's",
	} {
		eventually(t, reason+" is recorded once", func() bool {
			found := r.workspaceReports(t, "WS1", reason)
			return len(found) == 1 && strings.Contains(found[0]["message"].(string), want)
		})
	}
	// The chat's own stand-in is served, with the scheme in any case, and the other chat keeps its own.
	if status := callAsChat(t, entry); status != http.StatusOK || upstream.last() != "Bearer "+realToken {
		t.Fatalf("the chat's own call: %d, SAM got %q", status, upstream.last())
	}
	if status := callListener(t, url, "bearer "+entry["token"].(string)); status != http.StatusOK {
		t.Fatalf("lower-case scheme: %d", status)
	}
	if status := callAsChat(t, other); status != http.StatusOK || upstream.last() != "Bearer token-of-the-second-chat" {
		t.Fatalf("the second chat's call: %d, SAM got %q", status, upstream.last())
	}
}

// A listener inside a slot's own network namespace (a person's Linux machine) is kept to the slot
// by the namespace; chats started before the stand-in check existed present none and still work.
func TestAContainerListenerNeedsNoStandIn(t *testing.T) {
	r, upstream := toolsRig(t)
	_, got := r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(upstream.URL+"/mcp"))
	if status := callListener(t, samEntry(t, got)["url"].(string), ""); status != http.StatusOK || upstream.last() != "Bearer "+realToken {
		t.Fatalf("status %d, SAM got %q", status, upstream.last())
	}
}
