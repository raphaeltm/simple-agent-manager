package machine

import (
	"context"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/samtools"
)

// A stop answered late by the slot's agent cannot close the listener of a chat that resumed after it:
// stops and resumes of a workspace's chats reach the slot one at a time, as the slot handles them.
func TestAResumeWaitsForTheStopBeforeIt(t *testing.T) {
	r, upstream := toolsRig(t)
	_, got := r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(upstream.URL+"/mcp"))
	url := samEntry(t, got)["url"].(string)
	token := r.sam.management(t, "NODE1", "WS1", "user1")
	release := make(chan struct{})
	var releaseOnce sync.Once
	let := func() { releaseOnce.Do(func() { close(release) }) }
	t.Cleanup(let) // a failing test must not leave the stop held
	r.launcher.mu.Lock()
	r.launcher.holds, r.launcher.release = "/workspaces/WS1/agent-sessions/S1/stop", release
	r.launcher.mu.Unlock()
	reached := func(path string) bool {
		for _, hit := range r.launcher.hitsCopy() {
			if hit.path == path {
				return true
			}
		}
		return false
	}

	var wg sync.WaitGroup
	codes := map[string]int{}
	var mu sync.Mutex
	send := func(action string) {
		defer wg.Done()
		code := call(r.http, "POST", "/workspaces/WS1/agent-sessions/S1/"+action, token, route("WS1"), map[string]any{}).Code
		mu.Lock()
		codes[action] = code
		mu.Unlock()
	}
	wg.Add(1)
	go send("stop")
	for deadline := time.Now().Add(5 * time.Second); !reached("/workspaces/WS1/agent-sessions/S1/stop"); {
		if time.Now().After(deadline) {
			t.Fatal("the stop never reached the slot")
		}
		time.Sleep(5 * time.Millisecond)
	}
	wg.Add(1)
	go send("resume")
	time.Sleep(200 * time.Millisecond)
	resumedEarly := reached("/workspaces/WS1/agent-sessions/S1/resume")
	let()
	wg.Wait()
	if resumedEarly {
		t.Fatal("the resume reached the slot while the stop before it was unanswered")
	}
	if codes["stop"] != http.StatusOK || codes["resume"] != http.StatusOK {
		t.Fatalf("answers: %v", codes)
	}
	if r.slots.get("WS1").SamTools["S1"].Stopped {
		t.Fatal("the resumed chat is marked stopped")
	}
	if status := callListener(t, url, ""); status != http.StatusOK {
		t.Fatalf("the resumed chat's listener: %d", status)
	}
}

// A new chat's listener never takes the port a stopped chat of the slot still has: that chat's agent
// resumes with its address and would reach the new chat's listener.
func TestANewListenerAvoidsAStoppedChatsPort(t *testing.T) {
	r, upstream := toolsRig(t)
	_, first := r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(upstream.URL+"/mcp"))
	firstURL := samEntry(t, first)["url"].(string)
	if code := call(r.http, "POST", "/workspaces/WS1/agent-sessions/S1/stop", r.sam.management(t, "NODE1", "WS1", "user1"), route("WS1"), map[string]any{}).Code; code != http.StatusOK {
		t.Fatalf("stop: %d", code)
	}
	stoppedPort := r.slots.get("WS1").SamTools["S1"].Port
	// The system offers the stopped chat's port first, as it may once that port is free.
	offered := 0
	r.slots.samTools.open = func(c samtools.Config, ns samtools.ContainerNamespace, port int, up samtools.Upstream) (*samtools.Proxy, error) {
		if port == 0 && offered == 0 {
			offered++
			return samtools.OpenAt(c, ns, stoppedPort, up)
		}
		return samtools.OpenAt(c, ns, port, up)
	}
	second := sessionBody(upstream.URL + "/mcp")
	second["sessionId"] = "S2"
	_, got := r.deliver(t, "/workspaces/WS1/agent-sessions", withSamToken(second, "token-of-the-second-chat"))
	secondURL := samEntry(t, got)["url"].(string)
	if offered != 1 || strings.HasSuffix(secondURL, ":"+strconv.Itoa(stoppedPort)+"/mcp") {
		t.Fatalf("the second chat's address %s, the stopped chat's port %d, offered %d", secondURL, stoppedPort, offered)
	}
	if code := call(r.http, "POST", "/workspaces/WS1/agent-sessions/S1/resume", r.sam.management(t, "NODE1", "WS1", "user1"), route("WS1"), map[string]any{}).Code; code != http.StatusOK {
		t.Fatalf("resume: %d", code)
	}
	if callListener(t, firstURL, ""); upstream.last() != "Bearer "+realToken {
		t.Fatalf("the first chat's address reaches the listener that sends %q", upstream.last())
	}
	if callListener(t, secondURL, ""); upstream.last() != "Bearer token-of-the-second-chat" {
		t.Fatalf("the second chat's listener sends %q", upstream.last())
	}
}

// Only a slot whose agent this service started from its own binary gets a stand-in. A slot whose
// agent an earlier service started (its record has no LocalSamTools) keeps the direct configuration,
// as before, until its next start.
func TestASlotStartedByAnEarlierServiceKeepsTheDirectConfiguration(t *testing.T) {
	r, upstream := toolsRig(t)
	if !r.slots.get("WS1").LocalSamTools {
		t.Fatal("a slot this service started is not marked")
	}
	if err := r.slots.change("WS1", func(s *Slot) { s.LocalSamTools = false }); err != nil {
		t.Fatal(err)
	}
	_, got := r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(upstream.URL+"/mcp"))
	if entry := samEntry(t, got); entry["token"] != realToken || entry["url"] != upstream.URL+"/mcp" {
		t.Fatalf("an earlier agent's slot got %v", entry)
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
	if entry := samEntry(t, again); !strings.HasPrefix(entry["token"].(string), standInPrefix) {
		t.Fatalf("after the slot's start by this service: %v", entry)
	}
}
