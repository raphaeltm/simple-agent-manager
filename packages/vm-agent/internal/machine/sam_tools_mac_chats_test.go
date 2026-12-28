package machine

import (
	"context"
	"net"
	"net/http"
	"slices"
	"strconv"
	"testing"
	"time"
)

// restartMac starts a second service on the rig's machine, as after an update: the first one's held
// ports are gone with its process. before runs between the two, while nothing holds them.
func restartMac(t *testing.T, r *rig, upstream *mcpUpstream, before func(next *slotManager)) *slotManager {
	t.Helper()
	r.slots.releaseAllSamToolsPorts()
	next := newSlotManager(r.layout, r.slots.cp, macLauncher{r.launcher, accountLauncher{r.layout}})
	next.samTools.config.Transport = upstream.Client().Transport
	if before != nil {
		before(next)
	}
	ctx, cancel := context.WithCancel(context.Background())
	if err := next.begin(ctx); err != nil {
		cancel()
		t.Fatal(err)
	}
	done := make(chan struct{})
	go func() { next.keep(ctx); close(done) }()
	t.Cleanup(func() { cancel(); <-done; next.releaseAllSamToolsPorts() })
	return next
}

func (r *rig) chatAction(t *testing.T, session, action string) int {
	t.Helper()
	return call(r.http, "POST", "/workspaces/WS1/agent-sessions/"+session+"/"+action, r.sam.management(t, "NODE1", "WS1", "user1"), route("WS1"), map[string]any{}).Code
}

// A stopped chat keeps its port: a new chat of the workspace gets another one, so the stopped chat's
// agent, which still has the old address, never reaches the new chat's listener and its token.
func TestAMacNewChatAvoidsAStoppedChatsPort(t *testing.T) {
	r, upstream := macToolsRig(t)
	_, first := r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(upstream.URL+"/mcp"))
	firstURL, firstPort := samEntry(t, first)["url"].(string), entryPort(t, samEntry(t, first))
	if code := r.chatAction(t, "S1", "stop"); code != http.StatusOK {
		t.Fatalf("stop: %d", code)
	}
	_, second := r.deliver(t, "/workspaces/WS1/agent-sessions", withSamToken(sessionBodyFor("S2", upstream.URL+"/mcp"), "token-of-the-second-chat"))
	secondURL, secondPort := samEntry(t, second)["url"].(string), entryPort(t, samEntry(t, second))
	if secondPort == firstPort || !slices.Contains(r.block(t, "WS1"), secondPort) {
		t.Fatalf("the second chat got port %d; the stopped chat has %d", secondPort, firstPort)
	}
	if code := r.chatAction(t, "S1", "resume"); code != http.StatusOK {
		t.Fatalf("resume: %d", code)
	}
	if callListener(t, firstURL, ""); upstream.last() != "Bearer "+realToken {
		t.Fatalf("the first chat's address sends %q", upstream.last())
	}
	if callListener(t, secondURL, ""); upstream.last() != "Bearer token-of-the-second-chat" {
		t.Fatalf("the second chat's address sends %q", upstream.last())
	}
}

// A chat that starts again gets the address its agent already has, even when a lower port of the
// block has become free meanwhile.
func TestAMacChatKeepsItsAddressWhenItStartsAgain(t *testing.T) {
	r, upstream := macToolsRig(t)
	lowest := r.block(t, "WS1")[0]
	r.slots.releaseSamToolsPorts("WS1")
	squat, err := net.Listen("tcp", loopbackPort(lowest))
	if err != nil {
		t.Fatal(err)
	}
	if err := r.slots.holdSamToolsPorts("WS1"); err != nil {
		t.Fatal(err)
	}
	_, got := r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(upstream.URL+"/mcp"))
	url, port := samEntry(t, got)["url"].(string), entryPort(t, samEntry(t, got))
	if port == lowest {
		t.Fatal("the chat got a port another program held")
	}
	_ = squat.Close()
	if err := r.slots.ensureSamTools(context.Background(), "WS1"); err != nil || !heldByRoot([]int{lowest}) {
		t.Fatalf("the freed port was not taken back: %v", err)
	}
	if code := r.chatAction(t, "S1", "stop"); code != http.StatusOK {
		t.Fatalf("stop: %d", code)
	}
	_, again := r.deliver(t, "/workspaces/WS1/agent-sessions/S1/start", sessionBody(upstream.URL+"/mcp"))
	if entry := samEntry(t, again); entry == nil || entry["url"] != url {
		t.Fatalf("the chat started again at %v, not %s", entry, url)
	}
	if callListener(t, url, ""); upstream.last() != "Bearer "+realToken {
		t.Fatalf("the chat's address sends %q", upstream.last())
	}
}

// After a restart the listeners open again only once the filter check passes; until then the reason
// is recorded and the chat's address answers nothing.
func TestAMacRestartReopensNoListenerWhileTheFilterIsMissing(t *testing.T) {
	r, upstream := macToolsRig(t)
	_, got := r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(upstream.URL+"/mcp"))
	url := samEntry(t, got)["url"].(string)
	r.launcher.failGuard(errFilterMissing)
	restartMac(t, r, upstream, nil) // the check's own timer keeps its default: nothing but the reopen checks
	eventually(t, "the reason is recorded", func() bool { return len(r.reports(t, "sam_tools_filter_missing")) >= 1 })
	if answered(url) {
		t.Fatal("a listener opened while the filter was missing")
	}
}

// A machine removed from SAM reopens no listener after a restart.
func TestAMacRemovedFromSamReopensNoListener(t *testing.T) {
	r, upstream := macToolsRig(t)
	_, got := r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(upstream.URL+"/mcp"))
	url := samEntry(t, got)["url"].(string)
	if err := writePrivate(r.layout.Removed(), nil); err != nil {
		t.Fatal(err)
	}
	next := restartMac(t, r, upstream, func(next *slotManager) { next.samTools.guardEvery = 20 * time.Millisecond })
	eventually(t, "the checks run", func() bool { return heldByRoot(r.block(t, "WS1")) })
	time.Sleep(200 * time.Millisecond) // several checks
	if answered(url) || !next.removed.Load() {
		t.Fatal("a removed machine reopened a listener")
	}
}

// A program listening only on the IPv6 loopback address keeps its number too: the block's rules would
// cut it off on both.
func TestAMacAccountWhosePortAProgramHoldsOnIPv6IsNotGiven(t *testing.T) {
	squat, err := net.Listen("tcp6", net.JoinHostPort("::1", strconv.Itoa(samToolsPortsOf(0)[5])))
	if err != nil {
		t.Fatal("no IPv6 loopback, or the port is in use on this host:", err)
	}
	defer squat.Close()
	r, _ := macToolsRig(t)
	if got := r.block(t, "WS1"); got[0] != samToolsPortsOf(1)[0] {
		t.Fatalf("the first chat has block %v", got)
	}
}
