package machine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/samtools"
)

const realToken = "sam-mcp-real-token-1"

// mcpUpstream stands in for SAM's https MCP endpoint and records the bearer of each call.
type mcpUpstream struct {
	*httptest.Server
	mu      sync.Mutex
	auths   []string
	paths   []string
	queries []string
}

func newMCPUpstream(t *testing.T) *mcpUpstream {
	u := &mcpUpstream{}
	u.Server = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		u.mu.Lock()
		u.auths = append(u.auths, r.Header.Get("Authorization"))
		u.paths = append(u.paths, r.URL.Path)
		u.queries = append(u.queries, r.URL.RawQuery)
		u.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"jsonrpc":"2.0","id":1,"result":{}}`)
	}))
	t.Cleanup(u.Close)
	return u
}

func (u *mcpUpstream) lastPath() string {
	u.mu.Lock()
	defer u.mu.Unlock()
	if len(u.paths) == 0 {
		return ""
	}
	return u.paths[len(u.paths)-1]
}

func (u *mcpUpstream) last() string {
	u.mu.Lock()
	defer u.mu.Unlock()
	if len(u.auths) == 0 {
		return ""
	}
	return u.auths[len(u.auths)-1]
}

// toolsRig is a running slot WS1 whose chats' SAM tools go to upstream.
func toolsRig(t *testing.T) (*rig, *mcpUpstream) {
	t.Helper()
	r := newRig(t, &stubLauncher{shields: true})
	upstream := newMCPUpstream(t)
	r.slots.samTools.config.Transport = upstream.Client().Transport
	if w := r.create(t, "WS1"); w.Code != http.StatusAccepted {
		t.Fatalf("create: %d %s", w.Code, w.Body)
	}
	r.runs(t, "WS1")
	return r, upstream
}

func (l *stubLauncher) namespaceOf(id string) string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.namespaces[id]
}

func sessionBody(endpoint string) map[string]any {
	return map[string]any{"sessionId": "S1", "agentType": "claude-code", "mcpServers": []map[string]any{
		{"name": "sam-mcp", "url": endpoint, "token": realToken},
		{"name": "composio", "url": "https://mcp.example.test/x", "token": "third-party", "headers": []map[string]string{{"name": "x-api-key", "value": "k"}}},
	}}
}

// deliver sends SAM's session creation for S1 and returns what the slot's agent received.
func (r *rig) deliver(t *testing.T, path string, body any) (int, map[string]any) {
	t.Helper()
	before := len(r.launcher.hitsCopy())
	w := call(r.http, "POST", path, r.sam.management(t, "NODE1", "WS1", "user1"), route("WS1"), body)
	hits := r.launcher.hitsCopy()
	if len(hits) == before {
		return w.Code, nil
	}
	var got map[string]any
	if err := json.Unmarshal([]byte(hits[len(hits)-1].body), &got); err != nil {
		t.Fatalf("slot got %q: %v", hits[len(hits)-1].body, err)
	}
	return w.Code, got
}

func (l *stubLauncher) hitsCopy() []seen {
	l.mu.Lock()
	defer l.mu.Unlock()
	return append([]seen(nil), l.hits...)
}

func samEntry(t *testing.T, body map[string]any) map[string]any {
	t.Helper()
	servers, _ := body["mcpServers"].([]any)
	for _, server := range servers {
		entry := server.(map[string]any)
		if entry["name"] == "sam-mcp" {
			return entry
		}
	}
	return nil
}

func callListener(t *testing.T, url, authorization string) int {
	t.Helper()
	req, _ := http.NewRequest(http.MethodPost, url, strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"tools/list"}`))
	req.Header.Set("Content-Type", "application/json")
	if authorization != "" {
		req.Header.Set("Authorization", authorization)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("listener %s: %v", url, err)
	}
	res.Body.Close()
	return res.StatusCode
}

func TestSessionCreationReachesTheSlotWithoutTheToken(t *testing.T) {
	r, upstream := toolsRig(t)
	code, got := r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(upstream.URL+"/mcp"))
	if code != http.StatusOK || got == nil {
		t.Fatalf("creation: %d, slot got %v", code, got)
	}
	raw, _ := json.Marshal(got)
	if strings.Contains(string(raw), realToken) {
		t.Fatal("the real token reached the slot")
	}
	entry := samEntry(t, got)
	url, _ := entry["url"].(string)
	standIn, _ := entry["token"].(string)
	if !strings.HasPrefix(url, "http://127.0.0.1:") || !strings.HasPrefix(standIn, standInPrefix) {
		t.Fatalf("SAM's entry passed on as %v", entry)
	}
	// Everything else is passed on as SAM sent it.
	if got["agentType"] != "claude-code" || !strings.Contains(string(raw), `"value":"k"`) || !strings.Contains(string(raw), "third-party") {
		t.Fatalf("the rest of the call changed: %s", raw)
	}

	// The listener adds the real token, whatever the client sends: the stand-in, a made-up value, or
	// nothing. The stand-in itself never goes upstream.
	for _, auth := range []string{"Bearer " + standIn, "Bearer looks-like-a-real-token", ""} {
		if status := callListener(t, url, auth); status != http.StatusOK {
			t.Fatalf("listener with %q: %d", auth, status)
		}
		if upstream.last() != "Bearer "+realToken {
			t.Fatalf("upstream got %q", upstream.last())
		}
	}

	// The real token is in the slot's record, which only root reads and no slot mounts.
	info, err := os.Stat(r.layout.SlotFile("WS1"))
	if err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("slot record: %v %v", info, err)
	}
	if !strings.HasPrefix(r.layout.SlotFile("WS1"), r.layout.State()) {
		t.Fatal("slot record outside the service's state")
	}
	chat := r.slots.get("WS1").SamTools["S1"]
	if chat.Token != realToken || chat.StandIn != standIn || chat.Endpoint != upstream.URL+"/mcp" {
		t.Fatalf("record %+v", chat)
	}

	// A start of the same chat with a new token keeps its address and stand-in; the listener sends
	// the new token.
	code, again := r.deliver(t, "/workspaces/WS1/agent-sessions/S1/start", withSamToken(sessionBody(upstream.URL+"/mcp"), "token-of-the-next-start"))
	restarted := samEntry(t, again)
	if code != http.StatusOK || restarted["url"] != url || restarted["token"] != standIn {
		t.Fatalf("start: %d, entry %v", code, restarted)
	}
	if callListener(t, url, ""); upstream.last() != "Bearer token-of-the-next-start" {
		t.Fatalf("listener sends %q after a new delivery", upstream.last())
	}
}

func TestSessionToolsNeedTheWorkspacesManagementToken(t *testing.T) {
	r, upstream := toolsRig(t)
	for name, token := range map[string]string{
		"none":            "",
		"other workspace": r.sam.management(t, "NODE1", "WS2", "user1"),
	} {
		w := call(r.http, "POST", "/workspaces/WS1/agent-sessions", token, route("WS1"), sessionBody(upstream.URL+"/mcp"))
		if w.Code != http.StatusUnauthorized {
			t.Errorf("%s: %d", name, w.Code)
		}
	}
	if chats := r.slots.get("WS1").SamTools; len(chats) != 0 || len(r.launcher.hitsCopy()) != 1 {
		t.Fatalf("a refused call was recorded (%v) or passed on", chats)
	}
}

// No listener forwards to an endpoint that is not https (as on rented VMs).
func TestSessionToolsStayDirectForAnEndpointThatIsNotHTTPS(t *testing.T) {
	r, _ := toolsRig(t)
	_, got := r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody("http://api.example.test/mcp"))
	if entry := samEntry(t, got); entry["token"] != realToken {
		t.Fatalf("entry %v", entry)
	}
}

// Code in the slot can stop its container or swap it while the listener opens. The chat then gets no
// SAM tools at all rather than the token.
func TestSessionToolsAreWithheldWhenTheListenerCannotBeOpenedSafely(t *testing.T) {
	for name, setup := range map[string]func(*stubLauncher){
		"namespace unknown": func(l *stubLauncher) { l.namespaceErr = errors.New("container not running") },
		"container changed": func(l *stubLauncher) {
			calls := 0
			l.changeNamespace = func(id string) {
				calls++
				if calls == 2 {
					l.mu.Lock()
					l.namespaces[id] = "replaced"
					l.mu.Unlock()
				}
			}
		},
	} {
		t.Run(name, func(t *testing.T) {
			r, upstream := toolsRig(t)
			setup(r.launcher)
			code, got := r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(upstream.URL+"/mcp"))
			raw, _ := json.Marshal(got)
			if code != http.StatusOK || samEntry(t, got) != nil || strings.Contains(string(raw), realToken) {
				t.Fatalf("%d, slot got %s", code, raw)
			}
			if !strings.Contains(string(raw), "composio") {
				t.Fatal("the chat's other servers were dropped too")
			}
			if len(r.slots.get("WS1").SamTools) != 0 {
				t.Fatal("a withheld chat was recorded")
			}
		})
	}
}

func renewal(standIn, secret string) map[string]string {
	return map[string]string{"nodeId": "NODE1", "nodeToken": secret, "mcpToken": standIn}
}

func TestBrokerRenewsAStandInWithTheRealTokenAndKeepsTheRenewedOne(t *testing.T) {
	r, upstream := toolsRig(t)
	_, got := r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(upstream.URL+"/mcp"))
	standIn := samEntry(t, got)["token"].(string)
	url := samEntry(t, got)["url"].(string)
	r.sam.answers = map[string]any{"/api/workspaces/WS1/mcp-token/renew": map[string]any{
		"renewed": true, "token": "sam-mcp-real-token-2", "expiresAt": "2026-12-30T00:00:00Z",
		"previousExpiresAt": "2026-12-29T00:00:00Z", "nextCheckSeconds": 3600}}
	slot := r.slots.get("WS1")

	w := call(r.broker, "POST", "/slots/WS1/api/workspaces/WS1/mcp-token/renew", "cb-WS1", nil, renewal(standIn, slot.Secret))
	if w.Code != http.StatusOK {
		t.Fatalf("renewal: %d %s", w.Code, w.Body)
	}
	var answer map[string]any
	_ = json.Unmarshal(w.Body.Bytes(), &answer)
	if answer["token"] != standIn || answer["renewed"] != true || answer["previousExpiresAt"] != "2026-12-29T00:00:00Z" ||
		strings.Contains(w.Body.String(), "real-token") {
		t.Fatalf("the slot got %s", w.Body)
	}
	calls := r.sam.calls("/api/workspaces/WS1/mcp-token/renew")
	var sent map[string]any
	_ = json.Unmarshal([]byte(calls[0].body), &sent)
	if len(calls) != 1 || sent["mcpToken"] != realToken || sent["nodeToken"] != testNodeToken || sent["slotSecretShielded"] != true ||
		calls[0].auth != "Bearer cb-WS1" {
		t.Fatalf("SAM got %+v", calls)
	}
	if chat := r.slots.get("WS1").SamTools["S1"]; chat.Token != "sam-mcp-real-token-2" || chat.StandIn != standIn {
		t.Fatalf("record after renewal %+v", chat)
	}
	callListener(t, url, "")
	if upstream.last() != "Bearer sam-mcp-real-token-2" {
		t.Fatalf("listener still sends %q", upstream.last())
	}
}

// A slot that learns another slot's stand-in gets nothing for it: the broker looks only in the
// record of the slot whose secret came with the call. The owner's renewal above is the control.
func TestBrokerRefusesAnotherSlotsStandIn(t *testing.T) {
	r, upstream := toolsRig(t)
	_, got := r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(upstream.URL+"/mcp"))
	standIn := samEntry(t, got)["token"].(string)
	if w := r.create(t, "WS2"); w.Code != http.StatusAccepted {
		t.Fatal(w.Code)
	}
	r.runs(t, "WS2")
	two := r.slots.get("WS2")
	for name, try := range map[string]func() int{
		"another slot's stand-in": func() int {
			return call(r.broker, "POST", "/slots/WS2/api/workspaces/WS2/mcp-token/renew", "cb-WS2", nil, renewal(standIn, two.Secret)).Code
		},
		"a made-up stand-in": func() int {
			return call(r.broker, "POST", "/slots/WS1/api/workspaces/WS1/mcp-token/renew", "cb-WS1", nil,
				renewal(standInPrefix+"guess", r.slots.get("WS1").Secret)).Code
		},
	} {
		if code := try(); code != http.StatusUnauthorized {
			t.Errorf("%s: %d", name, code)
		}
	}
	if calls := r.sam.calls("/api/workspaces/"); len(calls) != 0 {
		t.Fatalf("SAM was asked: %+v", calls)
	}
}

// A chat delivered before this service kept tokens renews exactly as before.
func TestBrokerPassesARealTokenRenewalOnUnchanged(t *testing.T) {
	r, _ := toolsRig(t)
	r.sam.answers = map[string]any{"/api/workspaces/WS1/mcp-token/renew": map[string]any{"renewed": true, "token": "renewed-direct"}}
	w := call(r.broker, "POST", "/slots/WS1/api/workspaces/WS1/mcp-token/renew", "cb-WS1", nil, renewal("direct-token", r.slots.get("WS1").Secret))
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), "renewed-direct") {
		t.Fatalf("renewal: %d %s", w.Code, w.Body)
	}
	if calls := r.sam.calls("/api/workspaces/WS1/mcp-token/renew"); len(calls) != 1 || !strings.Contains(calls[0].body, `"mcpToken":"direct-token"`) {
		t.Fatalf("SAM got %+v", calls)
	}
}

func TestARestartRotatesTheKeptTokensBeforeTheSlotHearsOfIt(t *testing.T) {
	r, upstream := toolsRig(t)
	_, got := r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(upstream.URL+"/mcp"))
	url := samEntry(t, got)["url"].(string)
	r.sam.answers = map[string]any{"/api/workspaces/WS1/mcp-token/rotate": map[string]string{"token": "rotated-1"}}
	var rotatedFirst bool
	r.sam.onCall = func(path string) {
		if path == "/api/workspaces/WS1/mcp-token/rotate" {
			rotatedFirst = len(r.launcher.hitsCopy()) == 2 // the creation and the session, not the restart
		}
	}
	w := call(r.http, "POST", "/workspaces/WS1/restart", r.sam.management(t, "NODE1", "WS1", "user1"), route("WS1"),
		map[string]string{"evictionGeneration": secondRun, "callbackToken": "cb-new"})
	if w.Code != http.StatusOK {
		t.Fatalf("restart: %d %s", w.Code, w.Body)
	}
	calls := r.sam.calls("/api/workspaces/WS1/mcp-token/rotate")
	if len(calls) != 1 || calls[0].auth != "Bearer cb-new" || !strings.Contains(calls[0].body, realToken) || !rotatedFirst {
		t.Fatalf("rotation %+v, before the restart reached the slot: %v", calls, rotatedFirst)
	}
	if hits := r.launcher.hitsCopy(); hits[len(hits)-1].path != "/workspaces/WS1/restart" || strings.Contains(hits[len(hits)-1].body, "rotated-1") {
		t.Fatalf("the slot got %+v", hits[len(hits)-1])
	}
	callListener(t, url, "")
	if upstream.last() != "Bearer rotated-1" {
		t.Fatalf("listener sends %q after the restart", upstream.last())
	}
}

// A renewal that stores a newer token of the old generation while the restart's exchange is under way
// does not leave the chat with it: the exchange's result is not stored over the renewal's, and the
// renewed token is exchanged in turn.
func TestARestartRotatesATokenRenewedDuringItsExchange(t *testing.T) {
	r, upstream := toolsRig(t)
	_, got := r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(upstream.URL+"/mcp"))
	url := samEntry(t, got)["url"].(string)
	r.sam.answers = map[string]any{"/api/workspaces/WS1/mcp-token/rotate": map[string]string{"token": "rotated-1"}}
	renewedDuring := false
	r.sam.onCall = func(path string) {
		if path == "/api/workspaces/WS1/mcp-token/rotate" && !renewedDuring {
			renewedDuring = true
			if stored, err := r.slots.keepRenewedToken("WS1", "S1", realToken, "renewed-old-generation"); err != nil || !stored {
				t.Errorf("renewal during the exchange: stored %v, %v", stored, err)
			}
		}
	}
	if w := call(r.http, "POST", "/workspaces/WS1/restart", r.sam.management(t, "NODE1", "WS1", "user1"), route("WS1"),
		map[string]string{"evictionGeneration": secondRun, "callbackToken": "cb-new"}); w.Code != http.StatusOK {
		t.Fatalf("restart: %d %s", w.Code, w.Body)
	}
	calls := r.sam.calls("/api/workspaces/WS1/mcp-token/rotate")
	if len(calls) != 2 || !strings.Contains(calls[0].body, realToken) || !strings.Contains(calls[1].body, "renewed-old-generation") {
		t.Fatalf("exchanges: %+v", calls)
	}
	callListener(t, url, "")
	if upstream.last() != "Bearer rotated-1" {
		t.Fatalf("listener sends %q after the restart", upstream.last())
	}
}

func TestListenersComeBackAtTheirAddressWhenTheSlotStartsAgain(t *testing.T) {
	r, upstream := toolsRig(t)
	_, got := r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(upstream.URL+"/mcp"))
	url := samEntry(t, got)["url"].(string)
	before := r.launcher.namespaceOf("WS1")

	// The container ends (a reboot, a crash of the slot's agent); settle starts it again.
	if err := r.launcher.Stop(context.Background(), "WS1"); err != nil {
		t.Fatal(err)
	}
	if err := r.slots.settleSlot(context.Background(), "WS1"); err != nil {
		t.Fatal(err)
	}
	if r.launcher.namespaceOf("WS1") == before {
		t.Fatal("the slot did not start again in a new network")
	}
	if callListener(t, url, ""); upstream.last() != "Bearer "+realToken {
		t.Fatalf("listener at %s after the start: %q", url, upstream.last())
	}
	r.slots.samTools.mu.Lock()
	ns := r.slots.samTools.slots["WS1"].namespace
	r.slots.samTools.mu.Unlock()
	if ns != r.launcher.namespaceOf("WS1") {
		t.Fatalf("listeners in %s, slot in %s", ns, r.launcher.namespaceOf("WS1"))
	}
}

// After this service restarts, the running slot's chats get their listeners back at the recorded
// addresses from the slot's record alone.
func TestListenersComeBackAfterTheServiceRestarts(t *testing.T) {
	r, upstream := toolsRig(t)
	_, got := r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(upstream.URL+"/mcp"))
	url := samEntry(t, got)["url"].(string)
	r.slots.closeSamTools("WS1") // what the old process took with it

	next := newSlotManager(r.layout, r.slots.cp, r.launcher)
	next.samTools.config.Transport = upstream.Client().Transport
	if err := next.adopt(); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { next.keep(ctx); close(done) }()
	t.Cleanup(func() { cancel(); <-done; next.closeSamTools("WS1") })
	eventually(t, "the listener is back", func() bool {
		req, _ := http.NewRequest(http.MethodPost, url, strings.NewReader(`{}`))
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			return false
		}
		res.Body.Close()
		return upstream.last() == "Bearer "+realToken
	})
}

// Rule 73: a record without the field (an earlier service) means "not proxied", and changing any
// other field never wipes it.
func TestSlotRecordsWithAndWithoutSamTools(t *testing.T) {
	r, upstream := toolsRig(t)
	if chats := r.slots.get("WS1").SamTools; chats != nil {
		t.Fatalf("a record without the field reads as %v", chats)
	}
	if err := r.slots.ensureSamTools(context.Background(), "WS1"); err != nil {
		t.Fatal(err)
	}
	r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(upstream.URL+"/mcp"))
	if err := r.slots.change("WS1", func(s *Slot) { s.Generation = "g2" }); err != nil {
		t.Fatal(err)
	}
	stored := &Slot{}
	if err := readJSON(r.layout.SlotFile("WS1"), stored); err != nil || stored.SamTools["S1"].Token != realToken {
		t.Fatalf("record after another change: %+v %v", stored.SamTools, err)
	}
	// get hands out a copy.
	r.slots.get("WS1").SamTools["S1"] = SlotSamTools{}
	if r.slots.get("WS1").SamTools["S1"].Token != realToken {
		t.Fatal("a copy changed the stored record")
	}
}

func TestDeletingAWorkspaceEndsItsChatsSamTools(t *testing.T) {
	r, upstream := toolsRig(t)
	_, got := r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(upstream.URL+"/mcp"))
	url := samEntry(t, got)["url"].(string)
	if w := call(r.http, "DELETE", "/workspaces/WS1", r.sam.management(t, "NODE1", "WS1", "user1"), route("WS1"), deletion("WS1")); w.Code != http.StatusOK {
		t.Fatalf("delete: %d %s", w.Code, w.Body)
	}
	client := &http.Client{Timeout: 2 * time.Second}
	if res, err := client.Post(url, "application/json", strings.NewReader(`{}`)); err == nil {
		res.Body.Close()
		t.Fatal("a deleted workspace's listener still answers")
	}
	if _, err := os.Stat(r.layout.SlotFile("WS1")); !os.IsNotExist(err) {
		t.Fatal("the record with the tokens is still there")
	}
}

// An answer from SAM longer than a slot may receive is refused whole, on the plain path and the
// stand-in path alike: a cut-off body must never reach the slot as SAM's answer. The answer just
// under the limit is the control.
func TestBrokerRefusesAnAnswerLongerThanASlotMayReceive(t *testing.T) {
	r, upstream := toolsRig(t)
	_, got := r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(upstream.URL+"/mcp"))
	standIn := samEntry(t, got)["token"].(string)
	secret := r.slots.get("WS1").Secret
	const path = "/api/workspaces/WS1/mcp-token/renew"
	for name, size := range map[string]int{"at the limit": maxControlPlaneBytes, "one byte over": maxControlPlaneBytes + 1} {
		t.Run(name, func(t *testing.T) {
			r.sam.mu.Lock()
			r.sam.files = map[string]string{path: `{"renewed":false,"pad":"` + strings.Repeat("x", size-len(`{"renewed":false,"pad":""}`)) + `"}`}
			r.sam.mu.Unlock()
			plain := call(r.broker, "POST", "/slots/WS1"+path, "cb-WS1", nil, renewal("direct-token", secret))
			viaStandIn := call(r.broker, "POST", "/slots/WS1"+path, "cb-WS1", nil, renewal(standIn, secret))
			if size > maxControlPlaneBytes {
				if plain.Code != http.StatusBadGateway || viaStandIn.Code != http.StatusBadGateway {
					t.Fatalf("oversized answer: plain %d, stand-in %d", plain.Code, viaStandIn.Code)
				}
			} else if plain.Code != http.StatusOK || plain.Body.Len() != size {
				t.Fatalf("answer at the limit: %d, %d bytes", plain.Code, plain.Body.Len())
			}
			if chat := r.slots.get("WS1").SamTools["S1"]; chat.Token != realToken {
				t.Fatal("the record changed")
			}
		})
	}
}

// A chat SAM stops loses its listener until it resumes, and then answers at the address its agent
// already has; a stop or resume the slot's agent refuses changes nothing, and the workspace's other
// chat keeps its listener throughout.
func TestAStoppedChatsSamToolsComeBackWhenItResumes(t *testing.T) {
	r, upstream := toolsRig(t)
	_, one := r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(upstream.URL+"/mcp"))
	two := sessionBody(upstream.URL + "/mcp")
	two["sessionId"] = "S2"
	_, other := r.deliver(t, "/workspaces/WS1/agent-sessions", two)
	url, otherURL := samEntry(t, one)["url"].(string), samEntry(t, other)["url"].(string)
	send := func(action string) int {
		return call(r.http, "POST", "/workspaces/WS1/agent-sessions/S1/"+action, r.sam.management(t, "NODE1", "WS1", "user1"), route("WS1"), map[string]any{}).Code
	}
	refuse := func(path string) {
		r.launcher.mu.Lock()
		r.launcher.refuses = path
		r.launcher.mu.Unlock()
	}
	answers := func() bool {
		client := &http.Client{Timeout: 2 * time.Second}
		res, err := client.Post(url, "application/json", strings.NewReader(`{}`))
		if err != nil {
			return false
		}
		res.Body.Close()
		return true
	}

	refuse("/workspaces/WS1/agent-sessions/S1/stop")
	if code := send("stop"); code != http.StatusForbidden {
		t.Fatalf("refused stop: %d", code)
	}
	if callListener(t, url, ""); upstream.last() != "Bearer "+realToken || r.slots.get("WS1").SamTools["S1"].Stopped {
		t.Fatal("a refused stop ended the chat's SAM tools")
	}

	refuse("")
	if code := send("stop"); code != http.StatusOK {
		t.Fatalf("stop: %d", code)
	}
	if answers() {
		t.Fatal("a stopped chat's listener still answers")
	}
	if err := r.slots.ensureSamTools(context.Background(), "WS1"); err != nil {
		t.Fatal(err)
	}
	if answers() {
		t.Fatal("the next check reopened a stopped chat's listener")
	}
	if err := r.launcher.Stop(context.Background(), "WS1"); err != nil {
		t.Fatal(err)
	}
	if err := r.slots.settleSlot(context.Background(), "WS1"); err != nil {
		t.Fatal(err)
	}
	if answers() {
		t.Fatal("the slot's start reopened a stopped chat's listener")
	}
	if status := callListener(t, otherURL, ""); status != http.StatusOK {
		t.Fatalf("the other chat's listener after the slot's start: %d", status)
	}
	if chat := r.slots.get("WS1").SamTools["S1"]; !chat.Stopped || chat.Token != realToken {
		t.Fatalf("a stopped chat's record: stopped %v, token kept %v", chat.Stopped, chat.Token == realToken)
	}

	refuse("/workspaces/WS1/agent-sessions/S1/resume")
	if code := send("resume"); code != http.StatusForbidden {
		t.Fatalf("refused resume: %d", code)
	}
	if answers() || !r.slots.get("WS1").SamTools["S1"].Stopped {
		t.Fatal("a refused resume left the chat's listener open")
	}

	refuse("")
	if code := send("resume"); code != http.StatusOK {
		t.Fatalf("resume: %d", code)
	}
	if status := callListener(t, url, ""); status != http.StatusOK || upstream.last() != "Bearer "+realToken {
		t.Fatalf("a resumed chat at its address: %d", status)
	}
	if status := callListener(t, otherURL, ""); status != http.StatusOK {
		t.Fatalf("the other chat's listener: %d", status)
	}
}

// A stop the slot's agent did not carry out (a resume attempt that no longer owns the chat, answered
// with 200 and {"stopped":false}) leaves the running chat's SAM tools alone. The stop it does carry
// out still ends them.
func TestAStopTheSlotDidNotCarryOutLeavesTheChatsSamTools(t *testing.T) {
	r, upstream := toolsRig(t)
	_, got := r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(upstream.URL+"/mcp"))
	url := samEntry(t, got)["url"].(string)
	stop := func(body map[string]any) int {
		return call(r.http, "POST", "/workspaces/WS1/agent-sessions/S1/stop", r.sam.management(t, "NODE1", "WS1", "user1"), route("WS1"), body).Code
	}

	r.launcher.mu.Lock()
	r.launcher.declines = "/workspaces/WS1/agent-sessions/S1/stop"
	r.launcher.mu.Unlock()
	if code := stop(map[string]any{"resumeAttemptId": "an-older-attempt"}); code != http.StatusOK {
		t.Fatalf("declined stop: %d", code)
	}
	if chat := r.slots.get("WS1").SamTools["S1"]; chat.Stopped {
		t.Fatal("a stop the slot did not carry out marked the chat stopped")
	}
	if status := callListener(t, url, ""); status != http.StatusOK || upstream.last() != "Bearer "+realToken {
		t.Fatalf("the running chat's listener after a declined stop: %d", status)
	}

	r.launcher.mu.Lock()
	r.launcher.declines = ""
	r.launcher.mu.Unlock()
	if code := stop(map[string]any{}); code != http.StatusOK || !r.slots.get("WS1").SamTools["S1"].Stopped {
		t.Fatalf("stop: %d", code)
	}
	client := &http.Client{Timeout: 2 * time.Second}
	if res, err := client.Post(url, "application/json", strings.NewReader(`{}`)); err == nil {
		res.Body.Close()
		t.Fatal("a stopped chat's listener still answers")
	}
}

// A stop that was answered after a new delivery replaced the chat's entry leaves the new entry alone.
func TestAStopDoesNotEndANewerDelivery(t *testing.T) {
	r, upstream := toolsRig(t)
	r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(upstream.URL+"/mcp"))
	before := r.slots.stoppingSessionTools("WS1", "S1")
	_, again := r.deliver(t, "/workspaces/WS1/agent-sessions/S1/start", withSamToken(sessionBody(upstream.URL+"/mcp"), "token-of-the-next-start"))
	r.slots.stopSessionTools("WS1", "S1", before)
	if chat := r.slots.get("WS1").SamTools["S1"]; chat.Stopped {
		t.Fatal("a stale stop marked the new delivery stopped")
	}
	if status := callListener(t, samEntry(t, again)["url"].(string), ""); status != http.StatusOK {
		t.Fatalf("the new delivery's listener: %d", status)
	}
}

// When one chat's listener cannot reopen (its port is taken), the checks that follow open nothing
// else again: the other chat's listener, and its requests in flight, are left alone.
func TestAListenerThatCannotReopenLeavesTheOthersAlone(t *testing.T) {
	r, upstream := toolsRig(t)
	r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(upstream.URL+"/mcp"))
	two := sessionBody(upstream.URL + "/mcp")
	two["sessionId"] = "S2"
	r.deliver(t, "/workspaces/WS1/agent-sessions", two)
	listener := func(sessionID string) *samtools.Proxy {
		r.slots.samTools.mu.Lock()
		defer r.slots.samTools.mu.Unlock()
		return r.slots.samTools.slots["WS1"].proxies[sessionID]
	}
	first := listener("S1")
	r.slots.dropSessionListener("WS1", "S2")
	taken, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", r.slots.get("WS1").SamTools["S2"].Port))
	if err != nil {
		t.Fatal(err)
	}
	defer taken.Close()
	for range 3 {
		if err := r.slots.ensureSamTools(context.Background(), "WS1"); err != nil {
			t.Fatal(err)
		}
	}
	if listener("S1") != first || listener("S2") != nil {
		t.Fatalf("S1 replaced: %v, S2 opened: %v", listener("S1") != first, listener("S2") != nil)
	}
	taken.Close()
	if err := r.slots.ensureSamTools(context.Background(), "WS1"); err != nil {
		t.Fatal(err)
	}
	if listener("S1") != first || listener("S2") == nil || listener("S2").Port() != r.slots.get("WS1").SamTools["S2"].Port {
		t.Fatal("the missing listener did not come back at its port, or the open one was replaced")
	}
}

func withSamToken(body map[string]any, token string) map[string]any {
	servers := body["mcpServers"].([]map[string]any)
	servers[0]["token"] = token
	return body
}

// A refused delivery needs no undo: the slot's agent is handed the chat's own address and stand-in
// whether it takes the delivery or not (it may have kept the entry and failed later). A chat that was
// not running before is not running after the refusal, so its listener closes as a stopped chat's
// does; a running chat keeps its listener.
func TestARefusedDeliveryKeepsTheChatsEntry(t *testing.T) {
	r, upstream := toolsRig(t)
	refuse := func(path string) {
		r.launcher.mu.Lock()
		r.launcher.refuses = path
		r.launcher.mu.Unlock()
	}
	listening := func() bool {
		r.slots.samTools.mu.Lock()
		defer r.slots.samTools.mu.Unlock()
		return r.slots.samTools.slots["WS1"] != nil && r.slots.samTools.slots["WS1"].proxies["S1"] != nil
	}

	refuse("/workspaces/WS1/agent-sessions")
	code, refused := r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(upstream.URL+"/mcp"))
	if code != http.StatusForbidden {
		t.Fatalf("refused creation: %d", code)
	}
	if chat := r.slots.get("WS1").SamTools["S1"]; !chat.Stopped || listening() {
		t.Fatalf("a refused creation's chat: stopped %v, listening %v", chat.Stopped, listening())
	}

	refuse("")
	_, created := r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(upstream.URL+"/mcp"))
	entry := samEntry(t, created)
	if entry["url"] != samEntry(t, refused)["url"] || entry["token"] != samEntry(t, refused)["token"] || !listening() {
		t.Fatalf("the accepted creation after a refused one: %v, listening %v", entry, listening())
	}

	refuse("/workspaces/WS1/agent-sessions/S1/start")
	code, refusedStart := r.deliver(t, "/workspaces/WS1/agent-sessions/S1/start", withSamToken(sessionBody(upstream.URL+"/mcp"), "token-of-a-refused-start"))
	if code != http.StatusForbidden {
		t.Fatalf("refused start: %d", code)
	}
	again := samEntry(t, refusedStart)
	if again["url"] != entry["url"] || again["token"] != entry["token"] {
		t.Fatalf("a refused start handed the slot another entry: %v, before %v", again, entry)
	}
	if chat := r.slots.get("WS1").SamTools["S1"]; chat.Stopped || chat.StandIn != entry["token"] {
		t.Fatalf("a running chat after a refused start: %+v", chat)
	}
	if status := callListener(t, entry["url"].(string), ""); status != http.StatusOK {
		t.Fatalf("the chat after a refused start: %d", status)
	}
}

// SAM delivering the same token again (a retried call) keeps the stand-in the slot's agent holds.
func TestARetriedDeliveryKeepsItsStandIn(t *testing.T) {
	r, upstream := toolsRig(t)
	_, first := r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(upstream.URL+"/mcp"))
	_, retried := r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(upstream.URL+"/mcp"))
	if samEntry(t, first)["token"] != samEntry(t, retried)["token"] || samEntry(t, first)["url"] != samEntry(t, retried)["url"] {
		t.Fatal("a retried delivery changed the chat's stand-in or address")
	}
}

// SAM repeating a delivery after a renewal replaced the chat's token keeps the renewed token: the
// delivered one may already be retired. A delivery of a new token replaces it.
func TestARepeatedDeliveryAfterARenewalKeepsTheRenewedToken(t *testing.T) {
	r, upstream := toolsRig(t)
	_, first := r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(upstream.URL+"/mcp"))
	url := samEntry(t, first)["url"].(string)
	if stored, err := r.slots.keepRenewedToken("WS1", "S1", realToken, "renewed"); err != nil || !stored {
		t.Fatalf("renewal: stored %v, %v", stored, err)
	}
	_, repeated := r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(upstream.URL+"/mcp"))
	if samEntry(t, repeated)["token"] != samEntry(t, first)["token"] {
		t.Fatal("a repeated delivery changed the stand-in")
	}
	if callListener(t, url, ""); upstream.last() != "Bearer renewed" {
		t.Fatalf("listener sends %q after a repeated delivery", upstream.last())
	}
	r.deliver(t, "/workspaces/WS1/agent-sessions/S1/start", withSamToken(sessionBody(upstream.URL+"/mcp"), "a-new-token"))
	if callListener(t, url, ""); upstream.last() != "Bearer a-new-token" {
		t.Fatalf("listener sends %q after a new delivery", upstream.last())
	}
}

// A delivery whose answer was lost (the slot may have made the chat) is not undone: SAM's retry
// then finds the chat with the stand-in and address the slot already holds.
func TestADeliveryWhoseAnswerWasLostIsKept(t *testing.T) {
	r, upstream := toolsRig(t)
	r.launcher.mu.Lock()
	r.launcher.drops = "/workspaces/WS1/agent-sessions"
	r.launcher.mu.Unlock()
	code, lost := r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(upstream.URL+"/mcp"))
	if code != http.StatusBadGateway {
		t.Fatalf("lost answer: %d", code)
	}
	r.launcher.mu.Lock()
	r.launcher.drops = ""
	r.launcher.mu.Unlock()
	_, retried := r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(upstream.URL+"/mcp"))
	if samEntry(t, lost)["token"] != samEntry(t, retried)["token"] || samEntry(t, lost)["url"] != samEntry(t, retried)["url"] {
		t.Fatal("the retry after a lost answer got a new stand-in or address")
	}
	if status := callListener(t, samEntry(t, lost)["url"].(string), ""); status != http.StatusOK {
		t.Fatalf("the chat's listener after the retry: %d", status)
	}
}

// Stop and resume change this service's state, so they need SAM's management token here, as at the
// slot's agent. A stop or resume without it reaches nothing.
func TestStopAndResumeNeedTheWorkspacesManagementToken(t *testing.T) {
	r, upstream := toolsRig(t)
	_, got := r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(upstream.URL+"/mcp"))
	url := samEntry(t, got)["url"].(string)
	before := len(r.launcher.hitsCopy())
	for _, action := range []string{"stop", "resume"} {
		if code := call(r.http, "POST", "/workspaces/WS1/agent-sessions/S1/"+action, "", route("WS1"), map[string]any{}).Code; code != http.StatusUnauthorized {
			t.Fatalf("%s without a token: %d", action, code)
		}
	}
	if len(r.launcher.hitsCopy()) != before || r.slots.get("WS1").SamTools["S1"].Stopped {
		t.Fatal("a tokenless stop or resume reached the slot or changed the chat")
	}
	if status := callListener(t, url, ""); status != http.StatusOK {
		t.Fatalf("listener after tokenless calls: %d", status)
	}
	// The same stop with the token is carried out.
	if code := call(r.http, "POST", "/workspaces/WS1/agent-sessions/S1/stop", r.sam.management(t, "NODE1", "WS1", "user1"), route("WS1"), map[string]any{}).Code; code != http.StatusOK || !r.slots.get("WS1").SamTools["S1"].Stopped {
		t.Fatalf("stop with the token: %d", code)
	}
}

// A start of a stopped chat with the same token, refused by the slot's agent, leaves it stopped.
func TestARefusedStartOfAStoppedChatLeavesItStopped(t *testing.T) {
	r, upstream := toolsRig(t)
	_, got := r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(upstream.URL+"/mcp"))
	url := samEntry(t, got)["url"].(string)
	if code := call(r.http, "POST", "/workspaces/WS1/agent-sessions/S1/stop", r.sam.management(t, "NODE1", "WS1", "user1"), route("WS1"), map[string]any{}).Code; code != http.StatusOK {
		t.Fatalf("stop: %d", code)
	}
	r.launcher.mu.Lock()
	r.launcher.refuses = "/workspaces/WS1/agent-sessions/S1/start"
	r.launcher.mu.Unlock()
	if code, _ := r.deliver(t, "/workspaces/WS1/agent-sessions/S1/start", sessionBody(upstream.URL+"/mcp")); code != http.StatusForbidden {
		t.Fatalf("refused start: %d", code)
	}
	if !r.slots.get("WS1").SamTools["S1"].Stopped {
		t.Fatal("a refused start marked the stopped chat running")
	}
	client := &http.Client{Timeout: 2 * time.Second}
	if res, err := client.Post(url, "application/json", strings.NewReader(`{}`)); err == nil {
		res.Body.Close()
		t.Fatal("a refused start left the stopped chat's listener open")
	}
}

// Whatever SAM answers a stand-in renewal, the real token never reaches the slot: an answer that
// carries it anywhere but the renewed-token field becomes 502. Ordinary answers pass through intact.
func TestBrokerNeverHandsTheRealTokenToTheSlot(t *testing.T) {
	r, upstream := toolsRig(t)
	_, got := r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(upstream.URL+"/mcp"))
	standIn := samEntry(t, got)["token"].(string)
	secret := r.slots.get("WS1").Secret
	path := "/api/workspaces/WS1/mcp-token/renew"
	renew := func() *httptest.ResponseRecorder {
		return call(r.broker, "POST", "/slots/WS1"+path, "cb-WS1", nil, renewal(standIn, secret))
	}

	r.sam.mu.Lock()
	r.sam.files = map[string]string{path: `{"renewed":false,"nextCheckSeconds":60}`}
	r.sam.mu.Unlock()
	if w := renew(); w.Code != http.StatusOK || w.Body.String() != `{"renewed":false,"nextCheckSeconds":60}` {
		t.Fatalf("a renewal that is not due: %d %s", w.Code, w.Body)
	}

	r.sam.mu.Lock()
	r.sam.files = map[string]string{path: `{"renewed":false,"echo":"` + realToken + `"}`}
	r.sam.mu.Unlock()
	if w := renew(); w.Code != http.StatusBadGateway || strings.Contains(w.Body.String(), realToken) {
		t.Fatalf("an answer echoing the real token: %d %s", w.Code, w.Body)
	}

	r.sam.mu.Lock()
	r.sam.files = nil
	r.sam.status[path] = http.StatusForbidden
	r.sam.mu.Unlock()
	if w := renew(); w.Code != http.StatusForbidden {
		t.Fatalf("a refusal: %d", w.Code)
	}
	if chat := r.slots.get("WS1").SamTools["S1"]; chat.Token != realToken {
		t.Fatal("an answer without a renewed token changed the record")
	}
}

// A deletion that fails part-way (the container could not be removed yet) has already closed the
// chats' listeners and taken their tokens out of the record on disk: nothing may reach SAM as the
// workspace from then on, even though the slot and its record remain until SAM asks again.
func TestAFailedDeletionHasAlreadyEndedTheChatsSamTools(t *testing.T) {
	r, upstream := toolsRig(t)
	_, got := r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(upstream.URL+"/mcp"))
	url := samEntry(t, got)["url"].(string)
	r.launcher.mu.Lock()
	r.launcher.removeFails = 1
	r.launcher.mu.Unlock()
	if w := call(r.http, "DELETE", "/workspaces/WS1", r.sam.management(t, "NODE1", "WS1", "user1"), route("WS1"), deletion("WS1")); w.Code == http.StatusOK {
		t.Fatalf("delete with a failing removal: %d", w.Code)
	}
	client := &http.Client{Timeout: 2 * time.Second}
	if res, err := client.Post(url, "application/json", strings.NewReader(`{}`)); err == nil {
		res.Body.Close()
		t.Fatal("the listener still answers after a failed deletion")
	}
	raw, err := os.ReadFile(r.layout.SlotFile("WS1"))
	if err != nil {
		t.Fatalf("the record should remain until the deletion finishes: %v", err)
	}
	if strings.Contains(string(raw), realToken) || strings.Contains(string(raw), "standIn") {
		t.Fatal("the record on disk still holds the chat's token")
	}
}

// When the slot's record cannot be written, the chat is not passed on (503), no listener stays open,
// and nothing is left in memory for the next check to open a listener for. Once the record can be
// written again, the same delivery works.
func TestADeliveryWhoseRecordCannotBeWrittenReachesNothing(t *testing.T) {
	r, upstream := toolsRig(t)
	file := r.layout.SlotFile("WS1")
	saved, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(file); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(file, 0o700); err != nil { // a directory in the file's place: every write fails
		t.Fatal(err)
	}
	before := len(r.launcher.hitsCopy())
	if code, _ := r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(upstream.URL+"/mcp")); code != http.StatusServiceUnavailable {
		t.Fatalf("delivery with an unwritable record: %d", code)
	}
	if len(r.launcher.hitsCopy()) != before {
		t.Fatal("the chat reached the slot although its tools were not recorded")
	}
	if _, ok := r.slots.get("WS1").SamTools["S1"]; ok {
		t.Fatal("the unwritten entry stayed in memory")
	}
	if err := r.slots.ensureSamTools(context.Background(), "WS1"); err != nil {
		t.Fatal(err)
	}
	r.slots.samTools.mu.Lock()
	open := r.slots.samTools.slots["WS1"] != nil && len(r.slots.samTools.slots["WS1"].proxies) > 0
	r.slots.samTools.mu.Unlock()
	if open {
		t.Fatal("a listener is open for a chat that was never passed on")
	}

	if err := os.Remove(file); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(file, saved, 0o600); err != nil {
		t.Fatal(err)
	}
	code, got := r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(upstream.URL+"/mcp"))
	if code != http.StatusOK || callListener(t, samEntry(t, got)["url"].(string), "") != http.StatusOK {
		t.Fatalf("delivery once the record is writable: %d", code)
	}
}
