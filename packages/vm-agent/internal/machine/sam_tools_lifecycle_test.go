package machine

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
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

// probeTrip stands in for the transport to the slot's agent.
type probeTrip func(*http.Request) (*http.Response, error)

func (f probeTrip) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

// A refusal answered late cannot stop a chat that a later delivery started: deliveries go in order
// with the workspace's stops and resumes, so the later delivery reaches the slot only after the
// refusal was applied, and opens the chat's listener again.
func TestALateRefusalLeavesALaterDeliveryRunning(t *testing.T) {
	r, upstream := toolsRig(t)
	token := r.sam.management(t, "NODE1", "WS1", "user1")
	release := make(chan struct{})
	var releaseOnce sync.Once
	let := func() { releaseOnce.Do(func() { close(release) }) }
	t.Cleanup(let)
	arrived := make(chan []byte, 1)
	direct := r.slots.http.Transport
	r.slots.http.Transport = probeTrip(func(req *http.Request) (*http.Response, error) {
		if req.URL.Path != "/workspaces/WS1/agent-sessions" {
			return direct.RoundTrip(req)
		}
		body, _ := io.ReadAll(req.Body)
		arrived <- body
		<-release
		answer := httptest.NewRecorder()
		answer.WriteHeader(http.StatusForbidden)
		return answer.Result(), nil
	})

	var wg sync.WaitGroup
	var creation, start int
	wg.Add(1)
	go func() {
		defer wg.Done()
		creation = call(r.http, "POST", "/workspaces/WS1/agent-sessions", token, route("WS1"), sessionBody(upstream.URL+"/mcp")).Code
	}()
	var sent map[string]any
	select {
	case body := <-arrived:
		if err := json.Unmarshal(body, &sent); err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the creation never reached the slot")
	}
	url := samEntry(t, sent)["url"].(string)
	wg.Add(1)
	go func() {
		defer wg.Done()
		start = call(r.http, "POST", "/workspaces/WS1/agent-sessions/S1/start", token, route("WS1"), withSamToken(sessionBody(upstream.URL+"/mcp"), "newer-token")).Code
	}()
	time.Sleep(200 * time.Millisecond)
	let()
	wg.Wait()
	if creation != http.StatusForbidden || start != http.StatusOK {
		t.Fatalf("creation %d, start %d", creation, start)
	}
	if r.slots.get("WS1").SamTools["S1"].Stopped {
		t.Fatal("the started chat is marked stopped")
	}
	if status := callListener(t, url, ""); status != http.StatusOK || upstream.last() != "Bearer newer-token" {
		t.Fatalf("the started chat's listener: %d, sent %q", status, upstream.last())
	}
}

// A resume whose caller gave up while it waited for the chat's previous call changes nothing: the
// stopped chat's listener stays closed, and the resume does not reach the slot.
func TestAnAbandonedResumeLeavesTheChatStopped(t *testing.T) {
	r, upstream := toolsRig(t)
	_, got := r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(upstream.URL+"/mcp"))
	url := samEntry(t, got)["url"].(string)
	token := r.sam.management(t, "NODE1", "WS1", "user1")
	if code := call(r.http, "POST", "/workspaces/WS1/agent-sessions/S1/stop", token, route("WS1"), map[string]any{}).Code; code != http.StatusOK {
		t.Fatalf("stop: %d", code)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	req := httptest.NewRequest("POST", "/workspaces/WS1/agent-sessions/S1/resume", strings.NewReader(`{}`)).WithContext(ctx)
	req.Header.Set("Authorization", "Bearer "+token)
	for k, v := range route("WS1") {
		req.Header.Set(k, v)
	}
	before := len(r.launcher.hitsCopy())
	w := httptest.NewRecorder()
	r.http.ServeHTTP(w, req)
	if w.Code != http.StatusServiceUnavailable || len(r.launcher.hitsCopy()) != before {
		t.Fatalf("abandoned resume: %d, reached the slot: %v", w.Code, len(r.launcher.hitsCopy()) != before)
	}
	if !r.slots.get("WS1").SamTools["S1"].Stopped {
		t.Fatal("the abandoned resume marked the chat running")
	}
	if err := r.slots.ensureSamTools(context.Background(), "WS1"); err != nil {
		t.Fatal(err)
	}
	if _, err := (&http.Client{Timeout: time.Second}).Post(url, "application/json", strings.NewReader(`{}`)); err == nil {
		t.Fatal("the stopped chat's listener is open")
	}
}

// launcherHook runs a step whenever the slot's namespace is looked up.
type launcherHook struct {
	launcher
	onNamespace func()
}

func (h *launcherHook) Namespace(ctx context.Context, id string) (samtools.ContainerNamespace, error) {
	if h.onNamespace != nil {
		h.onNamespace()
	}
	return h.launcher.Namespace(ctx, id)
}

// A renewal stored while a repeated delivery opens the chat's listener is not written over by the
// delivery's older token.
func TestARenewalDuringARepeatedDeliveryIsKept(t *testing.T) {
	r, upstream := toolsRig(t)
	_, first := r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(upstream.URL+"/mcp"))
	url := samEntry(t, first)["url"].(string)
	var once sync.Once
	r.slots.launcher = &launcherHook{launcher: r.slots.launcher, onNamespace: func() {
		once.Do(func() {
			if stored, err := r.slots.keepRenewedToken("WS1", "S1", realToken, "renewed-token"); !stored || err != nil {
				t.Errorf("renewal: stored %v, %v", stored, err)
			}
		})
	}}
	if code, _ := r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(upstream.URL+"/mcp")); code != http.StatusOK {
		t.Fatalf("repeated delivery: %d", code)
	}
	if status := callListener(t, url, ""); status != http.StatusOK || upstream.last() != "Bearer renewed-token" {
		t.Fatalf("listener: %d, sent %q", status, upstream.last())
	}
}

// breakRecord puts a directory in place of the slot's record, so every write fails, and returns a
// step that restores it.
func breakRecord(t *testing.T, r *rig) func() {
	t.Helper()
	file := r.layout.SlotFile("WS1")
	saved, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	if err := errors.Join(os.Remove(file), os.Mkdir(file, 0o700)); err != nil {
		t.Fatal(err)
	}
	return func() {
		if err := errors.Join(os.Remove(file), os.WriteFile(file, saved, 0o600)); err != nil {
			t.Fatal(err)
		}
	}
}

// listenerOpen: the slot has an open SAM tools listener.
func listenerOpen(r *rig) bool {
	r.slots.samTools.mu.Lock()
	defer r.slots.samTools.mu.Unlock()
	return r.slots.samTools.slots["WS1"] != nil && len(r.slots.samTools.slots["WS1"].proxies) > 0
}

// A stop or resume whose record cannot be written leaves memory as the record says: a chat whose stop
// was not recorded is still running here and its listener reopens at the next check; a chat whose
// resume was not recorded stays stopped, with its listener closed.
func TestAnUnrecordedStopOrResumeLeavesMemoryAsTheRecordSays(t *testing.T) {
	r, upstream := toolsRig(t)
	r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(upstream.URL+"/mcp"))
	token := r.sam.management(t, "NODE1", "WS1", "user1")

	restore := breakRecord(t, r)
	call(r.http, "POST", "/workspaces/WS1/agent-sessions/S1/stop", token, route("WS1"), map[string]any{})
	if r.slots.get("WS1").SamTools["S1"].Stopped {
		t.Fatal("an unrecorded stop marked the chat stopped in memory")
	}
	if err := r.slots.ensureSamTools(context.Background(), "WS1"); err != nil {
		t.Fatal(err)
	}
	if !listenerOpen(r) {
		t.Fatal("the chat whose stop was not recorded has no listener after the next check")
	}
	restore()

	if code := call(r.http, "POST", "/workspaces/WS1/agent-sessions/S1/stop", token, route("WS1"), map[string]any{}).Code; code != http.StatusOK || !r.slots.get("WS1").SamTools["S1"].Stopped {
		t.Fatalf("recorded stop: %d", code)
	}
	restore = breakRecord(t, r)
	defer restore()
	call(r.http, "POST", "/workspaces/WS1/agent-sessions/S1/resume", token, route("WS1"), map[string]any{})
	if !r.slots.get("WS1").SamTools["S1"].Stopped {
		t.Fatal("an unrecorded resume marked the chat running in memory")
	}
	if err := r.slots.ensureSamTools(context.Background(), "WS1"); err != nil {
		t.Fatal(err)
	}
	if listenerOpen(r) {
		t.Fatal("the chat whose resume was not recorded has an open listener")
	}
}

// A resume with a body that SAM abandons while it waits for the stop before it changes nothing. Go's
// server notices a caller that hung up only once the body has been read, so the body is read before
// the wait.
func TestAnAbandonedResumeWithABodyLeavesTheChatStopped(t *testing.T) {
	r, upstream := toolsRig(t)
	r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(upstream.URL+"/mcp"))
	token := r.sam.management(t, "NODE1", "WS1", "user1")
	release := make(chan struct{})
	var releaseOnce sync.Once
	let := func() { releaseOnce.Do(func() { close(release) }) }
	t.Cleanup(let)
	r.launcher.mu.Lock()
	r.launcher.holds, r.launcher.release = "/workspaces/WS1/agent-sessions/S1/stop", release
	r.launcher.mu.Unlock()
	server := httptest.NewServer(r.http)
	defer server.Close()
	send := func(ctx context.Context, action, body string) (int, error) {
		req, err := http.NewRequestWithContext(ctx, "POST", server.URL+"/workspaces/WS1/agent-sessions/S1/"+action, strings.NewReader(body))
		if err != nil {
			return 0, err
		}
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("Content-Type", "application/json")
		for k, v := range route("WS1") {
			req.Header.Set(k, v)
		}
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			return 0, err
		}
		res.Body.Close()
		return res.StatusCode, nil
	}
	stopped := make(chan int, 1)
	go func() {
		code, _ := send(context.Background(), "stop", `{}`)
		stopped <- code
	}()
	for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(5 * time.Millisecond) {
		if hitPath(r, "/workspaces/WS1/agent-sessions/S1/stop") {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the stop never reached the slot")
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	resumed := make(chan struct{})
	go func() {
		defer close(resumed)
		_, _ = send(ctx, "resume", `{"restore":{"agentType":"claude-code"}}`)
	}()
	time.Sleep(200 * time.Millisecond)
	cancel()
	<-resumed
	time.Sleep(100 * time.Millisecond)
	let()
	if code := <-stopped; code != http.StatusOK {
		t.Fatalf("stop: %d", code)
	}
	time.Sleep(300 * time.Millisecond)
	if hitPath(r, "/workspaces/WS1/agent-sessions/S1/resume") {
		t.Fatal("the abandoned resume reached the slot")
	}
	if !r.slots.get("WS1").SamTools["S1"].Stopped {
		t.Fatal("the abandoned resume marked the chat running")
	}
}

// hitPath: the slot's agent got a call at path.
func hitPath(r *rig, path string) bool {
	for _, hit := range r.launcher.hitsCopy() {
		if hit.path == path {
			return true
		}
	}
	return false
}
