package machine

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/samtools"
)

// aiRig is a Mac slot WS1 with chat S1 delivered, and the slot agent's view of the broker.
type aiRig struct {
	*rig
	upstream *mcpUpstream
	entry    map[string]any // S1's SAM tools entry, as the slot's agent got it
	brokers  *httptest.Server
}

func newAIRig(t *testing.T) *aiRig {
	t.Helper()
	return newAIRigOn(t, macToolsRig)
}

// aiRigs are the two launchers whose machine service carries a chat's AI calls: a Mac's accounts
// and an own Linux machine's slot containers.
var aiRigs = map[string]func(*testing.T) (*rig, *mcpUpstream){"Mac": macToolsRig, "own Linux": toolsRig}

func newAIRigOn(t *testing.T, start func(*testing.T) (*rig, *mcpUpstream)) *aiRig {
	t.Helper()
	r, upstream := start(t)
	_, got := r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(upstream.URL+"/mcp"))
	entry := samEntry(t, got)
	if entry == nil {
		t.Fatal("S1 got no SAM tools entry")
	}
	brokers := httptest.NewServer(r.broker)
	t.Cleanup(brokers.Close)
	return &aiRig{rig: r, upstream: upstream, entry: entry, brokers: brokers}
}

// ask requests a route as the slot's agent does: through the real client, with the slot's secret.
func (r *aiRig) ask(t *testing.T, sessionID, use, base string) (samtools.MachineRouteGrant, error) {
	t.Helper()
	slot := r.slots.get("WS1")
	return samtools.RequestMachineRoute(context.Background(), &http.Client{Timeout: 5 * time.Second},
		r.brokers.URL+"/slots/WS1", slot.Secret, samtools.MachineRouteRequest{SessionID: sessionID, Use: use, Base: base})
}

func (r *aiRig) modelRoute(t *testing.T, sessionID string) samtools.MachineRouteGrant {
	t.Helper()
	grant, err := r.ask(t, sessionID, samtools.MachineRouteModels, r.upstream.URL+"/ai/v1")
	if err != nil {
		t.Fatalf("route for %s: %v", sessionID, err)
	}
	return grant
}

// callWith makes a call at url with the given headers and returns its status.
func callWith(t *testing.T, url string, headers map[string]string) int {
	t.Helper()
	req, _ := http.NewRequest(http.MethodPost, url, strings.NewReader(`{}`))
	req.Header.Set("Content-Type", "application/json")
	for name, value := range headers {
		req.Header.Set(name, value)
	}
	res, err := (&http.Client{Timeout: 5 * time.Second}).Do(req)
	if err != nil {
		t.Fatalf("call %s: %v", url, err)
	}
	res.Body.Close()
	return res.StatusCode
}

// A chat's model calls reach SAM with the workspace credential the machine keeps, presenting the
// chat's key as Bearer or as x-api-key; the key is no SAM credential and the agent gets no token.
func TestAIRouteCarriesAChatsModelCalls(t *testing.T) {
	forEachAIRig(t, func(t *testing.T, r *aiRig) {
		grant := r.modelRoute(t, "S1")
		if !strings.HasPrefix(grant.URL, "http://127.0.0.1:") || !strings.HasPrefix(grant.Key, aiKeyPrefix) || strings.Contains(grant.Key, "cb-WS1") {
			t.Fatalf("grant %q is not a local address with the chat's own key", grant.URL)
		}
		if grant.Key == r.entry["token"] {
			t.Fatal("the chat's AI key is its SAM tools stand-in")
		}
		for name, headers := range map[string]map[string]string{
			"Bearer":    {"Authorization": "Bearer " + grant.Key},
			"x-api-key": {"X-Api-Key": grant.Key},
		} {
			if got := callWith(t, grant.URL+"/responses", headers); got != http.StatusOK {
				t.Fatalf("%s call: %d", name, got)
			}
			if r.upstream.last() != "Bearer cb-WS1" || r.upstream.lastPath() != "/ai/v1/responses" {
				t.Fatalf("%s call reached SAM as %q at %q", name, r.upstream.last(), r.upstream.lastPath())
			}
		}
		// The same chat asking again (an agent restart) keeps its key.
		if again := r.modelRoute(t, "S1"); again.Key != grant.Key || again.URL != grant.URL {
			t.Fatal("a second start of the same chat got another key or address")
		}
	})
}

// Every credential opens its own route of its own chat only.
func TestAIRouteKeepsCredentialsApart(t *testing.T) {
	forEachAIRig(t, func(t *testing.T, r *aiRig) {
		grant := r.modelRoute(t, "S1")
		_, got := r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBodyFor("S2", r.upstream.URL+"/mcp"))
		other := r.modelRoute(t, "S2")
		standIn := r.entry["token"].(string)
		for _, tc := range []struct {
			name, url string
			headers   map[string]string
		}{
			{"the SAM tools stand-in on an AI path", grant.URL + "/responses", map[string]string{"Authorization": "Bearer " + standIn}},
			{"another chat's AI key", grant.URL + "/responses", map[string]string{"Authorization": "Bearer " + other.Key}},
			{"another chat's AI key as x-api-key", grant.URL + "/responses", map[string]string{"X-Api-Key": other.Key}},
			{"the right Bearer with another x-api-key", grant.URL + "/responses", map[string]string{"Authorization": "Bearer " + grant.Key, "X-Api-Key": other.Key}},
			{"no key", grant.URL + "/responses", nil},
			{"a Basic value", grant.URL + "/responses", map[string]string{"Authorization": "Basic " + grant.Key}},
		} {
			before := r.upstream.count()
			if code := callWith(t, tc.url, tc.headers); code != http.StatusUnauthorized || r.upstream.count() != before {
				t.Errorf("%s: status %d, reached SAM: %v", tc.name, code, r.upstream.count() != before)
			}
		}
		// The AI key on SAM tools: where the listener admits by stand-in (a Mac's shared loopback) it is
		// refused. In an own Linux slot container only the slot can reach the listener, which takes
		// every caller as the chat (SamToolsNeedsStandIn), so the key gains nothing there: SAM still
		// gets the workspace credential, never the AI key.
		before := r.upstream.count()
		code := callWith(t, r.entry["url"].(string), map[string]string{"Authorization": "Bearer " + grant.Key})
		if r.slots.launcher.SamToolsNeedsStandIn() {
			if code != http.StatusUnauthorized || r.upstream.count() != before {
				t.Errorf("the AI key on SAM tools: status %d, reached SAM: %v", code, r.upstream.count() != before)
			}
		} else if code != http.StatusOK || r.upstream.last() != "Bearer "+realToken {
			t.Errorf("the AI key on SAM tools: status %d, SAM got %q", code, r.upstream.last())
		}
		// Controls: each chat's own credential still works on its own routes.
		if callAsChat(t, r.entry) != http.StatusOK || callAsChat(t, samEntry(t, got)) != http.StatusOK {
			t.Fatal("a chat's SAM tools refused its own stand-in")
		}
		if callWith(t, grant.URL+"/responses", map[string]string{"Authorization": "Bearer " + grant.Key}) != http.StatusOK {
			t.Fatal("S1's own key was refused")
		}
		for _, report := range r.reports(t, "sam_tools_ai_") {
			message, _ := report["message"].(string)
			for _, secret := range []string{grant.Key, other.Key, standIn, "cb-WS1"} {
				if strings.Contains(message, secret) || strings.Contains(report["context"].(map[string]any)["reason"].(string), secret) {
					t.Fatal("a refusal report shows a credential")
				}
			}
		}
		if len(r.reports(t, "sam_tools_ai_wrong_key:S1")) != 1 || len(r.reports(t, "sam_tools_ai_no_key:S1")) != 1 {
			t.Fatal("the refusals were not each reported once")
		}
	})
}

// Codex renews at the chat's own path segment; SAM gets its one renewal address with the workspace
// credential, and any other segment or none is refused.
func TestAIRouteCarriesAChatsCodexRenewal(t *testing.T) {
	forEachAIRig(t, func(t *testing.T, r *aiRig) {
		grant, err := r.ask(t, "S1", samtools.MachineRouteCodexRenewal, "")
		if err != nil {
			t.Fatal(err)
		}
		_, _ = r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBodyFor("S2", r.upstream.URL+"/mcp"))
		other, err := r.ask(t, "S2", samtools.MachineRouteCodexRenewal, "")
		if err != nil {
			t.Fatal(err)
		}
		if grant.Key != "" || grant.URL == other.URL {
			t.Fatal("a renewal route carries a key, or two chats share one address")
		}
		base, segment, _ := strings.Cut(grant.URL, samtools.CodexRefreshPath+"/")
		_, otherSegment, _ := strings.Cut(other.URL, samtools.CodexRefreshPath+"/")
		for name, url := range map[string]string{
			"no segment":           base + samtools.CodexRefreshPath,
			"another segment":      base + samtools.CodexRefreshPath + "/x" + segment,
			"another chat's":       base + samtools.CodexRefreshPath + "/" + otherSegment,
			"an empty segment":     base + samtools.CodexRefreshPath + "/",
			"the AI key elsewhere": base + "/ai/v1/responses",
		} {
			before := r.upstream.count()
			if code := callWith(t, url, nil); code != http.StatusUnauthorized || r.upstream.count() != before {
				t.Errorf("%s: status %d, reached SAM: %v", name, code, r.upstream.count() != before)
			}
		}
		if code := callWith(t, grant.URL, nil); code != http.StatusOK {
			t.Fatalf("renewal at the chat's segment: %d", code)
		}
		r.upstream.mu.Lock()
		path, query := r.upstream.paths[len(r.upstream.paths)-1], r.upstream.queries[len(r.upstream.queries)-1]
		r.upstream.mu.Unlock()
		if path != codexRefreshUpstreamPath || query != "token=cb-WS1" {
			t.Fatalf("SAM got the renewal at %q", path)
		}
		if len(r.reports(t, "sam_tools_ai_no_renewal_path:S1")) != 1 || len(r.reports(t, "sam_tools_ai_wrong_renewal_path:S1")) != 1 {
			t.Fatal("a renewal with no segment and one at another segment were not each reported under their own reason")
		}
		for _, report := range r.reports(t, "sam_tools_ai_") {
			if message, _ := report["message"].(string); strings.Contains(message, segment) || strings.Contains(message, otherSegment) {
				t.Fatal("a refusal report shows a renewal segment")
			}
		}
	})
}

// The machine keeps one copy of the workspace credential per slot: a restart replaces it, a
// credential the slot's agent hands over replaces it when it is newer, and a renewal through the
// broker passes SAM's answer to the agent without writing it here (the agent hands it over).
func TestAIRouteFollowsTheKeptWorkspaceCredential(t *testing.T) {
	forEachAIRig(t, func(t *testing.T, r *aiRig) {
		grant := r.modelRoute(t, "S1")
		modelCall := func() string {
			t.Helper()
			if code := callWith(t, grant.URL+"/responses", map[string]string{"Authorization": "Bearer " + grant.Key}); code != http.StatusOK {
				t.Fatalf("model call: %d", code)
			}
			return r.upstream.last()
		}
		r.sam.answers = map[string]any{"/api/workspaces/WS1/mcp-token/rotate": map[string]string{"token": "rotated-1"}}
		if w := call(r.http, "POST", "/workspaces/WS1/restart", r.sam.management(t, "NODE1", "WS1", "user1"), route("WS1"),
			map[string]string{"evictionGeneration": secondRun, "callbackToken": "cb-restarted"}); w.Code != http.StatusOK {
			t.Fatalf("restart: %d %s", w.Code, w.Body)
		}
		if got := modelCall(); got != "Bearer cb-restarted" {
			t.Fatalf("after the restart the route sends %q", got)
		}
		current := r.sam.callback(t, "WS1", secondRun, 2*time.Hour)
		if got := r.handOver(t, current); got != "" {
			t.Fatalf("hand-over: %s", got)
		}
		if got := modelCall(); got != "Bearer "+current {
			t.Fatal("after the hand-over the route does not send the handed-over credential")
		}
		// A credential of the run the restart retired is refused, however late it expires.
		if got := r.handOver(t, r.sam.callback(t, "WS1", firstRun, 5*time.Hour)); got != samtools.MachineTokenOtherRun {
			t.Fatalf("a retired run's credential: %q", got)
		}
		renew := "/slots/WS1/api/workspaces/WS1/callback-token/renew"
		secret := r.slots.get("WS1").Secret
		r.sam.answers[strings.TrimPrefix(renew, "/slots/WS1")] = map[string]any{"renewed": true, "token": "cb-renewed"}
		if w := call(r.broker, "POST", renew, current, nil, map[string]any{"nodeId": "NODE1", "nodeToken": secret}); w.Code != http.StatusOK ||
			!strings.Contains(w.Body.String(), "cb-renewed") {
			t.Fatalf("renewal: %d", w.Code)
		}
		if got := modelCall(); got != "Bearer "+current {
			t.Fatal("a renewal answer was written here instead of reaching the agent only")
		}
		raw, err := os.ReadFile(r.layout.SlotFile("WS1"))
		if err != nil {
			t.Fatal(err)
		}
		info, _ := os.Stat(r.layout.SlotFile("WS1"))
		if strings.Count(string(raw), current) != 1 || strings.Contains(string(raw), "cb-restarted") || info.Mode().Perm()&0o077 != 0 {
			t.Fatalf("the slot's record does not hold exactly one root-only copy (mode %v)", info.Mode().Perm())
		}
	})
}

// A route granted for SAM's host stops when SAM delivers the chat's tools from another host: the
// workspace credential follows the host the chat's SAM tools are on, not one recorded earlier.
func TestAIRouteStopsWhenTheChatsHostChanges(t *testing.T) {
	forEachAIRig(t, func(t *testing.T, r *aiRig) {
		grant := r.modelRoute(t, "S1")
		moved := strings.Replace(r.upstream.URL, "127.0.0.1", "localhost", 1)
		if code, _ := r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(moved+"/mcp")); code != http.StatusOK {
			t.Fatalf("delivery from another host: %d", code)
		}
		before := r.upstream.count()
		if code := callWith(t, grant.URL+"/responses", map[string]string{"Authorization": "Bearer " + grant.Key}); code != http.StatusServiceUnavailable || r.upstream.count() != before {
			t.Fatalf("a model call after the host changed: %d, reached SAM: %v", code, r.upstream.count() != before)
		}
	})
}

// The broker refuses a route for a chat with no open listener, a request that is not one, an address
// off SAM's host, and a caller without the slot's secret.
func TestAIRouteRefusals(t *testing.T) {
	forEachAIRig(t, func(t *testing.T, r *aiRig) {
		refusal := func(err error) string {
			var refused *samtools.MachineRouteRefusal
			if !errors.As(err, &refused) {
				return "no refusal: " + errString(err)
			}
			return refused.Reason
		}
		if _, err := r.ask(t, "S9", samtools.MachineRouteModels, r.upstream.URL+"/ai/v1"); refusal(err) != samtools.MachineRouteChatNotOpen {
			t.Errorf("unknown chat: %s", refusal(err))
		}
		if _, err := r.ask(t, "S1", samtools.MachineRouteModels, "https://elsewhere.example.test/ai/v1"); refusal(err) != samtools.MachineRouteBaseRefused {
			t.Errorf("another host: %s", refusal(err))
		}
		if _, err := r.ask(t, "S1", samtools.MachineRouteModels, r.upstream.URL+"/api/workspaces"); refusal(err) != samtools.MachineRouteBaseRefused {
			t.Errorf("a path outside /ai/: %s", refusal(err))
		}
		if _, err := r.ask(t, "S1", "everything", ""); refusal(err) != samtools.MachineRouteBadRequest {
			t.Errorf("unknown use: %s", refusal(err))
		}
		_, err := samtools.RequestMachineRoute(context.Background(), http.DefaultClient, r.brokers.URL+"/slots/WS1", "not-the-secret",
			samtools.MachineRouteRequest{SessionID: "S1", Use: samtools.MachineRouteModels, Base: r.upstream.URL + "/ai/v1"})
		var refused *samtools.MachineRouteRefusal
		if !errors.As(err, &refused) || refused.Status != http.StatusUnauthorized {
			t.Errorf("without the slot's secret: %v", err)
		}
		// Control: the same chat with a good request gets its route.
		r.modelRoute(t, "S1")
	})
}

func errString(err error) string {
	if err == nil {
		return "nil"
	}
	return err.Error()
}

// Both launchers that carry the route tell their slots so, grant it, and carry a chat's model calls
// with the credential the machine keeps. A launcher that does not carry it is refused by the broker,
// its slots are told so, and its listeners carry no AI call.
func TestAIRouteIsOfferedWhereTheLauncherCarriesIt(t *testing.T) {
	for name, start := range aiRigs {
		t.Run(name, func(t *testing.T) {
			r := newAIRigOn(t, start)
			env := r.slots.environment(r.slots.get("WS1"), place{Dir: t.TempDir()})
			if !slices.Contains(env, config.EnvSlotAIRoute+"=1") {
				t.Fatalf("the slot's agent is not told %s=1", config.EnvSlotAIRoute)
			}
			grant := r.modelRoute(t, "S1")
			if got := callWith(t, grant.URL+"/responses", map[string]string{"Authorization": "Bearer " + grant.Key}); got != http.StatusOK {
				t.Fatalf("model call: %d", got)
			}
			if r.upstream.last() != "Bearer cb-WS1" || r.upstream.lastPath() != "/ai/v1/responses" {
				t.Fatalf("model call reached SAM as %q at %q", r.upstream.last(), r.upstream.lastPath())
			}
		})
	}
	t.Run("launcher without the route", func(t *testing.T) {
		r := newRig(t, &stubLauncher{shields: true, noAIRoute: true})
		upstream := newMCPUpstream(t)
		r.slots.samTools.config.Transport = upstream.Client().Transport
		if w := r.create(t, "WS1"); w.Code != http.StatusAccepted {
			t.Fatalf("create: %d %s", w.Code, w.Body)
		}
		r.runs(t, "WS1")
		env := r.slots.environment(r.slots.get("WS1"), place{Dir: t.TempDir()})
		if !slices.Contains(env, config.EnvSlotAIRoute+"=0") {
			t.Errorf("the slot's agent is not told %s=0", config.EnvSlotAIRoute)
		}
		_, got := r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(upstream.URL+"/mcp"))
		base := strings.TrimSuffix(samEntry(t, got)["url"].(string), samtools.Path)
		brokers := httptest.NewServer(r.broker)
		defer brokers.Close()
		_, err := samtools.RequestMachineRoute(context.Background(), http.DefaultClient, brokers.URL+"/slots/WS1", r.slots.get("WS1").Secret,
			samtools.MachineRouteRequest{SessionID: "S1", Use: samtools.MachineRouteModels, Base: upstream.URL + "/ai/v1"})
		var refused *samtools.MachineRouteRefusal
		if !errors.As(err, &refused) || refused.Reason != samtools.MachineRouteNotOffered {
			t.Fatalf("route: %v", err)
		}
		before := upstream.count()
		if code := callWith(t, base+"/ai/v1/responses", nil); code == http.StatusOK || upstream.count() != before {
			t.Fatalf("a listener whose launcher does not carry the route carried an AI call: %d", code)
		}
		// Liveness: the same listener still carries the chat's SAM tools.
		if status := callListener(t, base+samtools.Path, ""); status != http.StatusOK || upstream.last() != "Bearer "+realToken {
			t.Fatalf("the listener did not carry SAM tools: %d %q", status, upstream.last())
		}
	})
}

// forEachAIRig runs a test on each launcher that carries the route, so a Mac and an own Linux
// machine are held to the same contract.
func forEachAIRig(t *testing.T, test func(*testing.T, *aiRig)) {
	t.Helper()
	for name, start := range aiRigs {
		t.Run(name, func(t *testing.T) { test(t, newAIRigOn(t, start)) })
	}
}
