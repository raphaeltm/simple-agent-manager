package machine

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
)

// macToolsRig is a running slot WS1 on a Mac: its listeners are on this machine's loopback, in the
// block of ports its account number gives it.
func macToolsRig(t *testing.T) (*rig, *mcpUpstream) {
	t.Helper()
	layout := Layout{Root: t.TempDir()}
	if err := errors.Join(layout.create(), os.Mkdir(layout.Chats(), 0o711)); err != nil {
		t.Fatal(err)
	}
	stub := &stubLauncher{servers: map[string]*httptest.Server{}}
	r := newRigAt(t, macLauncher{stub, accountLauncher{layout}}, layout)
	r.launcher = stub
	upstream := newMCPUpstream(t)
	r.slots.samTools.config.Transport = upstream.Client().Transport
	if w := r.create(t, "WS1"); w.Code != http.StatusAccepted {
		t.Fatalf("create: %d %s", w.Code, w.Body)
	}
	r.runs(t, "WS1")
	return r, upstream
}

func (r *rig) block(t *testing.T, workspace string) []int {
	t.Helper()
	ports, err := accountLauncher{r.layout}.SamToolsPorts(workspace)
	if err != nil {
		t.Fatal(err)
	}
	return ports
}

// deliverTo sends SAM's session creation to workspace and returns what its agent received.
func (r *rig) deliverTo(t *testing.T, workspace string, body any) (int, map[string]any) {
	t.Helper()
	before := len(r.launcher.hitsCopy())
	w := call(r.http, "POST", "/workspaces/"+workspace+"/agent-sessions", r.sam.management(t, "NODE1", workspace, "user1"), route(workspace), body)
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

// releaseAllSamToolsPorts frees every block the manager holds, as the end of its process does.
func (m *slotManager) releaseAllSamToolsPorts() {
	m.samTools.mu.Lock()
	workspaces := make([]string, 0, len(m.samTools.blocks))
	for workspaceID := range m.samTools.blocks {
		workspaces = append(workspaces, workspaceID)
	}
	m.samTools.mu.Unlock()
	for _, workspaceID := range workspaces {
		m.releaseSamToolsPorts(workspaceID)
	}
	m.samTools.mu.Lock()
	for port, h := range m.samTools.probes {
		h.release()
		delete(m.samTools.probes, port)
	}
	m.samTools.mu.Unlock()
}

func sessionBodyFor(sessionID, endpoint string) map[string]any {
	body := sessionBody(endpoint)
	body["sessionId"] = sessionID
	return body
}

func entryPort(t *testing.T, entry map[string]any) int {
	t.Helper()
	url, _ := entry["url"].(string)
	rest, ok := strings.CutPrefix(url, "http://127.0.0.1:")
	port, err := strconv.Atoi(strings.TrimSuffix(rest, "/mcp"))
	if !ok || err != nil {
		t.Fatalf("entry %v is not a local address", entry)
	}
	return port
}

// bindable says whether this process could take the port: false while someone holds it.
func bindable(port int) bool {
	listener, err := net.Listen("tcp", loopbackPort(port))
	if err != nil {
		return false
	}
	_ = listener.Close()
	return true
}

func (r *rig) reports(t *testing.T, reason string) []map[string]any {
	t.Helper()
	var found []map[string]any
	for _, call := range r.sam.calls("/api/nodes/NODE1/errors") {
		var body struct {
			Errors []map[string]any `json:"errors"`
		}
		if err := json.Unmarshal([]byte(call.body), &body); err != nil {
			t.Fatalf("error report %q: %v", call.body, err)
		}
		for _, entry := range body.Errors {
			details, _ := entry["context"].(map[string]any)
			if got, _ := details["reason"].(string); strings.HasPrefix(got, reason) {
				found = append(found, entry)
			}
		}
	}
	return found
}

func TestAMacChatGetsSamToolsOnAPortOfItsOwnBlock(t *testing.T) {
	r, upstream := macToolsRig(t)
	code, got := r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(upstream.URL+"/mcp"))
	raw, _ := json.Marshal(got)
	entry := samEntry(t, got)
	if code != http.StatusOK || entry == nil || strings.Contains(string(raw), realToken) {
		t.Fatalf("%d, slot got %s", code, raw)
	}
	if token, _ := entry["token"].(string); !strings.HasPrefix(token, standInPrefix) {
		t.Fatalf("the slot holds %q, not a stand-in", token)
	}
	port := entryPort(t, entry)
	if !slices.Contains(r.block(t, "WS1"), port) {
		t.Fatalf("port %d is not in the chat's block %v", port, r.block(t, "WS1"))
	}
	if callAsChat(t, entry); upstream.last() != "Bearer "+realToken {
		t.Fatalf("the listener sent %q", upstream.last())
	}
	if chat := r.slots.get("WS1").SamTools["S1"]; chat.Token != realToken || chat.Port != port {
		t.Fatalf("record %+v", chat)
	}
	// The filter was checked at the guard's own port, which root holds and no chat's user can use.
	r.launcher.mu.Lock()
	probes := slices.Clone(r.launcher.probes)
	r.launcher.mu.Unlock()
	if len(probes) == 0 || probes[len(probes)-1] != samToolsProbePort() || bindable(samToolsProbePort()) || bindable(samToolsProbePort()+samToolsProbeCount-1) {
		t.Fatalf("the filter was checked at %v", probes)
	}
}

// Root binds the whole block before the chat's user runs anything, and a port no listener has
// answers nothing.
func TestAMacChatsBlockIsRootsBeforeItsUserRunsAnything(t *testing.T) {
	layout := Layout{Root: t.TempDir()}
	if err := errors.Join(layout.create(), os.Mkdir(layout.Chats(), 0o711)); err != nil {
		t.Fatal(err)
	}
	stub := &stubLauncher{servers: map[string]*httptest.Server{}}
	free := map[int]bool{}
	stub.beforeStart = func(id string) {
		ports, err := accountLauncher{layout}.SamToolsPorts(id)
		if err != nil {
			t.Error(err)
		}
		for _, port := range ports {
			free[port] = bindable(port)
		}
	}
	r := newRigAt(t, macLauncher{stub, accountLauncher{layout}}, layout)
	r.launcher = stub
	if w := r.create(t, "WS1"); w.Code != http.StatusAccepted {
		t.Fatalf("create: %d", w.Code)
	}
	r.runs(t, "WS1")
	if len(free) != samToolsBlock {
		t.Fatalf("checked %d ports", len(free))
	}
	for port, ok := range free {
		if ok {
			t.Errorf("port %d could be taken when the slot started", port)
		}
	}
	conn, err := net.DialTimeout("tcp", loopbackPort(r.block(t, "WS1")[0]), time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	if n, err := conn.Read(make([]byte, 1)); n != 0 || !errors.Is(err, io.EOF) {
		t.Fatalf("a held port answered: %d %v", n, err)
	}
}

func TestAMacChatsNinthSessionHasNoSamToolsAndARecordedReason(t *testing.T) {
	r, upstream := macToolsRig(t)
	ports := map[int]bool{}
	for i := 1; i <= samToolsBlock; i++ {
		_, got := r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBodyFor("S"+strconv.Itoa(i), upstream.URL+"/mcp"))
		ports[entryPort(t, samEntry(t, got))] = true
	}
	if len(ports) != samToolsBlock {
		t.Fatalf("%d chats share %d ports", samToolsBlock, len(ports))
	}
	code, got := r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBodyFor("S9", upstream.URL+"/mcp"))
	raw, _ := json.Marshal(got)
	if code != http.StatusOK || samEntry(t, got) != nil || strings.Contains(string(raw), realToken) || !strings.Contains(string(raw), "composio") {
		t.Fatalf("%d, the ninth chat's slot got %s", code, raw)
	}
	eventually(t, "the reason is recorded", func() bool {
		found := r.reports(t, "sam_tools_withheld:S9")
		return len(found) == 1 && found[0]["workspaceId"] == "WS1" && strings.Contains(found[0]["message"].(string), "none of the workspace's 8") && !strings.Contains(found[0]["message"].(string), "%!")
	})
}

// A new workspace does not get an account whose block another program already listens on.
func TestAMacAccountWhosePortsAnotherProgramHoldsIsNotGiven(t *testing.T) {
	squat, err := net.Listen("tcp", loopbackPort(samToolsPortsOf(0)[3])) // a fresh machine's first chat is number 0
	if err != nil {
		t.Fatal("the port is in use on this host:", err)
	}
	defer squat.Close()
	r, _ := macToolsRig(t)
	if got := r.block(t, "WS1"); got[0] != samToolsPortsOf(1)[0] {
		t.Fatalf("the first chat has block %v", got)
	}
}

// A port of a workspace's block that another program bound after the workspace got it is skipped,
// recorded, and taken once it is free again.
func TestAMacPortThatAnotherProgramHoldsIsSkipped(t *testing.T) {
	r, upstream := macToolsRig(t)
	first := r.block(t, "WS1")[0]
	r.slots.releaseSamToolsPorts("WS1") // as across a restart of the service
	squat, err := net.Listen("tcp", loopbackPort(first))
	if err != nil {
		t.Fatal(err)
	}
	defer squat.Close()
	if err := r.slots.holdSamToolsPorts("WS1"); err != nil {
		t.Fatal(err)
	}
	eventually(t, "the taken port is recorded", func() bool {
		found := r.reports(t, "sam_tools_port_taken")
		return len(found) == 1 && found[0]["workspaceId"] == "WS1"
	})
	_, got := r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(upstream.URL+"/mcp"))
	if port := entryPort(t, samEntry(t, got)); port == first || !slices.Contains(r.block(t, "WS1"), port) {
		t.Fatalf("the chat got port %d", port)
	}
	_ = squat.Close()
	if err := r.slots.ensureSamTools(context.Background(), "WS1"); err != nil {
		t.Fatal(err)
	}
	if bindable(first) {
		t.Fatal("the freed port was not taken back")
	}
}

// watch runs the manager's SAM tools checks every few milliseconds until the test ends.
func watch(t *testing.T, m *slotManager) {
	t.Helper()
	m.samTools.guardEvery = 20 * time.Millisecond
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { m.watchSamTools(ctx); close(done) }()
	t.Cleanup(func() { cancel(); <-done })
}

func (l *stubLauncher) failGuard(err error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.guardErr = err
}

func TestAMacsListenersCloseWhileTheFilterIsMissingAndComeBack(t *testing.T) {
	r, upstream := macToolsRig(t)
	_, got := r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(upstream.URL+"/mcp"))
	entry := samEntry(t, got)
	url := entry["url"].(string)
	callAsChat(t, entry)
	watch(t, r.slots)

	r.launcher.failGuard(errFilterMissing)
	eventually(t, "the listener closes", func() bool { return !answered(url) })
	calls := upstream.count()
	time.Sleep(100 * time.Millisecond) // several checks
	if answered(url) || upstream.count() != calls {
		t.Fatal("a request reached SAM while the filter was missing")
	}
	eventually(t, "the reason is recorded", func() bool { return len(r.reports(t, "sam_tools_filter_missing")) == 1 })
	// A chat that starts meanwhile gets no SAM tools at all.
	_, got = r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBodyFor("S2", upstream.URL+"/mcp"))
	if samEntry(t, got) != nil {
		t.Fatal("a chat got SAM tools while the filter was missing")
	}

	r.launcher.failGuard(nil)
	eventually(t, "the listener comes back by itself", func() bool { return answered(url) })
	if callAsChat(t, entry); upstream.last() != "Bearer "+realToken {
		t.Fatalf("the listener sent %q", upstream.last())
	}
	if code := callListener(t, url, ""); code != http.StatusUnauthorized {
		t.Fatalf("the reopened listener served a caller without the stand-in: %d", code)
	}
	eventually(t, "the recovery is recorded", func() bool {
		found := r.reports(t, "sam_tools_filter_missing")
		return len(found) == 2 && found[1]["level"] == "info"
	})
}

func TestTheSamToolsCheckIntervalHasADefaultAndAnOverride(t *testing.T) {
	for value, want := range map[string]time.Duration{
		"": defaultSamToolsGuardInterval, "5s": 5 * time.Second, "soon": defaultSamToolsGuardInterval,
		"-1s": defaultSamToolsGuardInterval, "0": defaultSamToolsGuardInterval,
	} {
		lookup := func(name string) string {
			if name != samToolsGuardIntervalEnv {
				t.Fatalf("read %s", name)
			}
			return value
		}
		if got := samToolsGuardInterval(lookup); got != want {
			t.Errorf("%q: %v", value, got)
		}
	}
	if newSamToolsListeners("https://api.example.test").guardEvery != defaultSamToolsGuardInterval {
		t.Error("the default is not what a new service uses")
	}
}

func (u *mcpUpstream) count() int {
	u.mu.Lock()
	defer u.mu.Unlock()
	return len(u.auths)
}

// callAsChat calls a chat's listener as its coding agent does: presenting the stand-in its slot got.
func callAsChat(t *testing.T, entry map[string]any) int {
	t.Helper()
	return callListener(t, entry["url"].(string), "Bearer "+entry["token"].(string))
}

// servesChat says whether the chat's listener forwards a call its coding agent makes.
func servesChat(entry map[string]any) bool {
	req, _ := http.NewRequest(http.MethodPost, entry["url"].(string), strings.NewReader(`{}`))
	req.Header.Set("Authorization", "Bearer "+entry["token"].(string))
	res, err := (&http.Client{Timeout: 2 * time.Second}).Do(req)
	if err != nil {
		return false
	}
	res.Body.Close()
	return res.StatusCode == http.StatusOK
}

// answered says whether an MCP call to url got an answer.
func answered(url string) bool {
	req, _ := http.NewRequest(http.MethodPost, url, strings.NewReader(`{}`))
	res, err := (&http.Client{Timeout: 2 * time.Second}).Do(req)
	if err != nil {
		return false
	}
	res.Body.Close()
	return true
}

// The next chat with the number gets the user and the block, and nothing of the chat before it.
func TestAMacNumberUsedAgainKeepsNothingOfTheChatBefore(t *testing.T) {
	r, upstream := macToolsRig(t)
	_, got := r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(upstream.URL+"/mcp"))
	url := samEntry(t, got)["url"].(string)
	block := r.block(t, "WS1")
	if status := r.remove(t, "WS1"); status != http.StatusOK {
		t.Fatalf("delete: %d", status)
	}
	if answered(url) {
		t.Fatal("the deleted chat's listener answered")
	}
	for _, port := range block {
		if !bindable(port) {
			t.Fatalf("port %d is still held after the chat is gone", port)
		}
	}
	r.create(t, "WS2")
	r.runs(t, "WS2")
	if !slices.Equal(r.block(t, "WS2"), block) {
		t.Fatalf("the number was not used again: %v", r.block(t, "WS2"))
	}
	if answered(url) {
		t.Fatal("the next chat inherited a listener")
	}
	_, got = r.deliverTo(t, "WS2", sessionBody(upstream.URL+"/mcp"))
	if callAsChat(t, samEntry(t, got)); upstream.last() != "Bearer "+realToken {
		t.Fatalf("the next chat's listener sent %q", upstream.last())
	}
}

// After the service restarts, a running Mac chat gets its block back and its listener at its address.
func TestAMacListenerComesBackAfterTheServiceRestarts(t *testing.T) {
	r, upstream := macToolsRig(t)
	_, got := r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(upstream.URL+"/mcp"))
	entry := samEntry(t, got)
	r.slots.releaseSamToolsPorts("WS1") // what the old process took with it

	next := newSlotManager(r.layout, r.slots.cp, macLauncher{r.launcher, accountLauncher{r.layout}})
	next.samTools.config.Transport = upstream.Client().Transport
	if err := next.adopt(); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { next.keep(ctx); close(done) }()
	t.Cleanup(func() { cancel(); <-done; next.releaseAllSamToolsPorts() })
	eventually(t, "the listener is back", func() bool { return servesChat(entry) && upstream.last() == "Bearer "+realToken })
	if code := callListener(t, entry["url"].(string), ""); code != http.StatusUnauthorized {
		t.Fatalf("the listener opened after the restart served a caller without the stand-in: %d", code)
	}
	for _, port := range r.block(t, "WS1") {
		if bindable(port) {
			t.Fatalf("port %d is not held again", port)
		}
	}
}

// A container's listeners need no held ports: its namespace keeps them to it.
func TestAContainerSlotHoldsNoPorts(t *testing.T) {
	r, upstream := toolsRig(t)
	_, got := r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(upstream.URL+"/mcp"))
	if samEntry(t, got) == nil {
		t.Fatal("no entry")
	}
	if r.slots.holdsSamToolsPorts() {
		t.Fatal("a container slot holds ports")
	}
}

func TestThePacketFilterRulesKeepEachBlockToItsUser(t *testing.T) {
	atDefaultSamToolsPorts(t)
	anchor, rules := filterRules([]int{0, 1, 999})
	for _, want := range []string{
		`anchor "samtools" on lo0 proto tcp from any to any port 40000:48007`,
		`anchor "samtools" on lo0 proto tcp from any to any port 18200:20199`,
		"block return out quick from any to 169.254.0.0/16 user 5199 >< 6202",
	} {
		if !strings.Contains(anchor, want+"\n") {
			t.Errorf("the anchor lacks %q:\n%s", want, anchor)
		}
	}
	want := []string{
		"block return in quick on lo0 proto tcp from any to any port 40000:40007 user != 0",
		"block return in quick on lo0 proto tcp from any to any port 40000:40007 group != 6204",
		"block return out quick on lo0 proto tcp from any to any port 40000:40007 user != 5200",
		"block return in quick on lo0 proto tcp from any to any port 18200 user != 5200",
		"block return out quick on lo0 proto tcp from any to any port 18200 user != 5200",
		"block return in quick on lo0 proto tcp from any to any port 18201 user != 5200",
		"block return out quick on lo0 proto tcp from any to any port 18201 user != 5200",
		"block return in quick on lo0 proto tcp from any to any port 40008:40015 user != 0",
		"block return in quick on lo0 proto tcp from any to any port 40008:40015 group != 6204",
		"block return out quick on lo0 proto tcp from any to any port 40008:40015 user != 5201",
		"block return in quick on lo0 proto tcp from any to any port 18202 user != 5201",
		"block return out quick on lo0 proto tcp from any to any port 18202 user != 5201",
		"block return in quick on lo0 proto tcp from any to any port 18203 user != 5201",
		"block return out quick on lo0 proto tcp from any to any port 18203 user != 5201",
		"block return in quick on lo0 proto tcp from any to any port 47992:47999 user != 0",
		"block return in quick on lo0 proto tcp from any to any port 47992:47999 group != 6204",
		"block return out quick on lo0 proto tcp from any to any port 47992:47999 user != 6199",
		"block return in quick on lo0 proto tcp from any to any port 20198 user != 6199",
		"block return out quick on lo0 proto tcp from any to any port 20198 user != 6199",
		"block return in quick on lo0 proto tcp from any to any port 20199 user != 6199",
		"block return out quick on lo0 proto tcp from any to any port 20199 user != 6199",
		// The guard's own port answers only its own user, which runs nothing else.
		"block return in quick on lo0 proto tcp from any to any port 48000:48007 user != 0",
		"block return in quick on lo0 proto tcp from any to any port 48000:48007 group != 6204",
		"block return out quick on lo0 proto tcp from any to any port 48000:48007 user != 6202",
	}
	if got := strings.Split(strings.TrimSpace(rules), "\n"); !slices.Equal(got, want) {
		t.Errorf("rules:\n%s", rules)
	}
	// Numbers no workspace has get no rules: their ports are the Mac owner's.
	if _, none := filterRules(nil); strings.Contains(none, "40000:40007") || portRules(none, probePorts()) != 3 {
		t.Errorf("rules with no workspace:\n%s", none)
	}
	// The blocks lie between the chats' own ports and the ports macOS hands out for connections.
	if firstPort+2*accountLimit > firstSamToolsPort || samToolsProbePort() != firstSamToolsPort+samToolsBlock*accountLimit || samToolsProbePort()+samToolsProbeCount > 49152 {
		t.Fatal("the SAM tools ports overlap other ports")
	}
	// The tests' blocks lie between the chats' own ports and the ports Linux hands out.
	if test := testFirstSamToolsPort; firstPort+2*accountLimit > test || test+samToolsBlock*accountLimit+samToolsProbeCount > 32768 {
		t.Fatal("the tests' SAM tools ports overlap other ports")
	}
}

// A number gets its block's rules when a workspace is given it, before its account runs anything, and
// loses them when the workspace is deleted.
func TestAMacBlockHasRulesOnlyWhileAWorkspaceHasIt(t *testing.T) {
	r, _ := macToolsRig(t)
	if rules := loadedSamToolsRules(); portRules(rules, blockPorts(0)) != 3 {
		t.Fatalf("WS1's block has no rules:\n%s", rules)
	}
	if w := r.create(t, "WS2"); w.Code != http.StatusAccepted {
		t.Fatalf("create: %d", w.Code)
	}
	r.runs(t, "WS2")
	if rules := loadedSamToolsRules(); portRules(rules, blockPorts(0)) != 3 || portRules(rules, blockPorts(1)) != 3 {
		t.Fatalf("rules with two workspaces:\n%s", rules)
	}
	if status := r.remove(t, "WS2"); status != http.StatusOK {
		t.Fatalf("delete: %d", status)
	}
	if rules := loadedSamToolsRules(); portRules(rules, blockPorts(1)) != 0 || portRules(rules, blockPorts(0)) != 3 {
		t.Fatalf("rules after the delete:\n%s", rules)
	}
	if !bindable(samToolsPortsOf(1)[0]) {
		t.Fatal("the deleted workspace's block is still held")
	}
}

// While the service restarts its ports are not held; a chat that binds its own listener's port then
// only loses its own SAM tools, sees why, and gets them back by itself once the port is free.
func TestAMacChatThatTakesItsPortDuringARestartGetsItsToolsBackByItself(t *testing.T) {
	r, upstream := macToolsRig(t)
	_, got := r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(upstream.URL+"/mcp"))
	entry := samEntry(t, got)
	port := entryPort(t, entry)
	r.slots.releaseAllSamToolsPorts() // what the old process took with it
	squat, err := net.Listen("tcp", loopbackPort(port))
	if err != nil {
		t.Fatal(err)
	}
	defer squat.Close()

	next := newSlotManager(r.layout, r.slots.cp, macLauncher{r.launcher, accountLauncher{r.layout}})
	next.samTools.config.Transport = upstream.Client().Transport
	next.samTools.guardEvery = 20 * time.Millisecond
	if err := next.adopt(); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { next.keep(ctx); close(done) }()
	t.Cleanup(func() { cancel(); <-done; next.releaseAllSamToolsPorts() })

	eventually(t, "the taken port is recorded", func() bool {
		found := r.workspaceReports(t, "WS1", "sam_tools_port_taken")
		return len(found) == 1 && found[0]["level"] == "warn"
	})
	_ = squat.Close()
	eventually(t, "the listener is back", func() bool { return servesChat(entry) && upstream.last() == "Bearer "+realToken })
	if code := callListener(t, entry["url"].(string), ""); code != http.StatusUnauthorized {
		t.Fatalf("the listener opened after the restart served a caller without the stand-in: %d", code)
	}
	eventually(t, "the recovery is recorded", func() bool {
		found := r.workspaceReports(t, "WS1", "sam_tools_port_taken")
		return len(found) == 2 && found[1]["level"] == "info"
	})
}
