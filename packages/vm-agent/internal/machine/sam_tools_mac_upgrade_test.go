package machine

import (
	"context"
	"strings"
	"testing"
)

// A Mac slot whose agent an earlier service started marks LocalSamTools but would drop the stand-in
// the Mac's listener checks: its chats keep the direct configuration, as before, until the slot's
// next start by this service, and then get the stand-in.
func TestAMacSlotWhoseAgentDropsTheStandInKeepsTheDirectConfiguration(t *testing.T) {
	r, upstream := macToolsRig(t)
	if slot := r.slots.get("WS1"); !slot.LocalSamTools || !slot.CallerCheckReady {
		t.Fatalf("a slot this service started is not marked: %+v", slot)
	}
	if err := r.slots.change("WS1", func(s *Slot) { s.CallerCheckReady = false }); err != nil {
		t.Fatal(err)
	}
	_, got := r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(upstream.URL+"/mcp"))
	if entry := samEntry(t, got); entry["token"] != realToken || entry["url"] != upstream.URL+"/mcp" {
		t.Fatalf("an earlier agent's Mac slot got %v", entry)
	}
	if _, ok := r.slots.get("WS1").SamTools["S1"]; ok {
		t.Fatal("a direct chat was recorded")
	}

	if err := r.launcher.Stop(context.Background(), "WS1"); err != nil {
		t.Fatal(err)
	}
	if err := r.slots.settleSlot(context.Background(), "WS1"); err != nil {
		t.Fatal(err)
	}
	_, again := r.deliver(t, "/workspaces/WS1/agent-sessions/S1/start", sessionBody(upstream.URL+"/mcp"))
	entry := samEntry(t, again)
	if token, _ := entry["token"].(string); !strings.HasPrefix(token, standInPrefix) {
		t.Fatalf("after the slot's start by this service: %v", entry)
	}
	if callAsChat(t, entry); upstream.last() != "Bearer "+realToken {
		t.Fatalf("the listener sent %q", upstream.last())
	}
}

// Control: a container's listener checks no stand-in, so an agent that drops it is fine there and
// the slot still gets SAM tools at its local address.
func TestAContainerSlotNeedsNoCallerCheckReadyAgent(t *testing.T) {
	r, upstream := toolsRig(t)
	if err := r.slots.change("WS1", func(s *Slot) { s.CallerCheckReady = false }); err != nil {
		t.Fatal(err)
	}
	_, got := r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(upstream.URL+"/mcp"))
	if token, _ := samEntry(t, got)["token"].(string); !strings.HasPrefix(token, standInPrefix) {
		t.Fatalf("a container slot got %v", samEntry(t, got))
	}
}
