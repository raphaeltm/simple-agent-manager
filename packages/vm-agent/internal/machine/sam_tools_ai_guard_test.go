package machine

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"sync"
	"testing"

	"github.com/workspace/vm-agent/internal/samtools"
)

// workspaceToken is a token shaped as SAM's workspace credential; its signature is not checked here.
func workspaceToken(t *testing.T, workspace, generation string, exp float64) string {
	t.Helper()
	claims := map[string]any{"workspace": workspace, "scope": "workspace", "exp": exp, "cgen": generation}
	payload, err := json.Marshal(claims)
	if err != nil {
		t.Fatal(err)
	}
	return "eyJhbGciOiJSUzI1NiJ9." + base64.RawURLEncoding.EncodeToString(payload) + ".sig"
}

// nodeScopedToken is workspaceToken with the node scope.
func nodeScopedToken(t *testing.T, workspace, generation string, exp float64) string {
	t.Helper()
	claims := map[string]any{"workspace": workspace, "scope": "node", "exp": exp, "cgen": generation}
	payload, err := json.Marshal(claims)
	if err != nil {
		t.Fatal(err)
	}
	return "eyJhbGciOiJSUzI1NiJ9." + base64.RawURLEncoding.EncodeToString(payload) + ".sig"
}

// sends is the credential a model call through the chat's route reaches SAM with.
func (r *aiRig) sends(t *testing.T, grant samtools.MachineRouteGrant) string {
	t.Helper()
	if code := callWith(t, grant.URL+"/responses", map[string]string{"Authorization": "Bearer " + grant.Key}); code != http.StatusOK {
		t.Fatalf("model call: %d", code)
	}
	return r.upstream.last()
}

// renew sends a renewal through the broker as the slot's agent does, presenting a token, with SAM
// answering answer.
func (r *aiRig) renew(t *testing.T, presented, answer string) {
	t.Helper()
	path := "/api/workspaces/WS1/callback-token/renew"
	r.sam.answers = map[string]any{path: map[string]any{"renewed": true, "token": answer}}
	secret := r.slots.get("WS1").Secret
	if w := call(r.broker, "POST", "/slots/WS1"+path, presented, nil, map[string]any{"nodeId": "NODE1", "nodeToken": secret}); w.Code != http.StatusOK {
		t.Fatalf("renewal: %d", w.Code)
	}
}

// The kept copy follows renewals the service did not see presented: a record written before the
// service kept renewals, and an answer that reached the service but not the agent. A token of another
// generation, an older one, or another workspace's is never kept.
func TestMacKeptCredentialFollowsRenewalsOfItsGeneration(t *testing.T) {
	const gen, retired = "gen-current", "gen-retired"
	t.Run("a record written before the service kept renewals", func(t *testing.T) {
		r := newAIRig(t)
		grant := r.modelRoute(t, "S1")
		created := workspaceToken(t, "WS1", gen, 1000)
		if err := r.slots.change("WS1", func(s *Slot) { s.CallbackToken = created }); err != nil {
			t.Fatal(err)
		}
		// The agent renewed twice without the service; it now presents a token the record never held.
		renewed := workspaceToken(t, "WS1", gen, 3000)
		r.renew(t, workspaceToken(t, "WS1", gen, 2000), renewed)
		if got := r.sends(t, grant); got != "Bearer "+renewed {
			t.Fatal("a renewal of the kept copy's generation was not kept")
		}
	})
	t.Run("an answer that reached the service but not the agent", func(t *testing.T) {
		r := newAIRig(t)
		grant := r.modelRoute(t, "S1")
		first := workspaceToken(t, "WS1", gen, 1000)
		if err := r.slots.change("WS1", func(s *Slot) { s.CallbackToken = first }); err != nil {
			t.Fatal(err)
		}
		lost := workspaceToken(t, "WS1", gen, 2000)
		r.renew(t, first, lost) // kept here; the agent never got it and renews first again
		again := workspaceToken(t, "WS1", gen, 3000)
		r.renew(t, first, again)
		if got := r.sends(t, grant); got != "Bearer "+again {
			t.Fatal("the renewal after a lost answer was not kept")
		}
	})
	t.Run("refused: another generation, an earlier expiry, another workspace", func(t *testing.T) {
		r := newAIRig(t)
		grant := r.modelRoute(t, "S1")
		kept := workspaceToken(t, "WS1", gen, 2000)
		if err := r.slots.change("WS1", func(s *Slot) { s.CallbackToken = kept }); err != nil {
			t.Fatal(err)
		}
		other := workspaceToken(t, "WS1", gen, 1500)
		for name, answer := range map[string]string{
			"an older generation":     workspaceToken(t, "WS1", retired, 9000),
			"the same expiry":         workspaceToken(t, "WS1", gen, 2000),
			"an earlier expiry":       workspaceToken(t, "WS1", gen, 1000),
			"another workspace":       workspaceToken(t, "WS2", gen, 9000),
			"no generation":           workspaceToken(t, "WS1", "", 9000),
			"claims that do not read": "not-a-token",
		} {
			r.renew(t, other, answer)
			if got := r.sends(t, grant); got != "Bearer "+kept {
				t.Errorf("%s: the kept copy was replaced", name)
			}
		}
		// Control: the next renewal of this generation is kept.
		next := workspaceToken(t, "WS1", gen, 3000)
		r.renew(t, other, next)
		if got := r.sends(t, grant); got != "Bearer "+next {
			t.Fatal("control: a later token of the kept generation was not kept")
		}
	})
	t.Run("refused: the kept copy has no generation", func(t *testing.T) {
		r := newAIRig(t)
		grant := r.modelRoute(t, "S1")
		kept := workspaceToken(t, "WS1", "", 2000)
		if err := r.slots.change("WS1", func(s *Slot) { s.CallbackToken = kept }); err != nil {
			t.Fatal(err)
		}
		r.renew(t, workspaceToken(t, "WS1", "", 1500), workspaceToken(t, "WS1", "", 9000))
		if got := r.sends(t, grant); got != "Bearer "+kept {
			t.Fatal("a token without a generation was replaced by one the service never saw presented")
		}
		// Control: presenting the kept copy still renews it.
		next := workspaceToken(t, "WS1", "", 9500)
		r.renew(t, kept, next)
		if got := r.sends(t, grant); got != "Bearer "+next {
			t.Fatal("control: a renewal presenting the kept copy was not kept")
		}
	})
	t.Run("a slot restarted before the service kept restart tokens", func(t *testing.T) {
		r := newAIRig(t)
		grant := r.modelRoute(t, "S1")
		// The record holds the run SAM restarted the slot with, but still the creation token.
		created := workspaceToken(t, "WS1", "gen-created", 1000)
		if err := r.slots.change("WS1", func(s *Slot) {
			s.Generation = secondRun
			s.CallbackToken = created
		}); err != nil {
			t.Fatal(err)
		}
		for name, answer := range map[string]string{
			"neither generation":  workspaceToken(t, "WS1", firstRun, 9000),
			"another workspace":   workspaceToken(t, "WS2", secondRun, 9000),
			"an earlier expiry":   workspaceToken(t, "WS1", secondRun, 500),
			"the run, node scope": nodeScopedToken(t, "WS1", secondRun, 9000),
		} {
			r.renew(t, workspaceToken(t, "WS1", secondRun, 1500), answer)
			if got := r.sends(t, grant); got != "Bearer "+created {
				t.Fatalf("refused case %q replaced the kept copy", name)
			}
		}
		renewed := workspaceToken(t, "WS1", secondRun, 3000)
		r.renew(t, workspaceToken(t, "WS1", secondRun, 2000), renewed)
		if got := r.sends(t, grant); got != "Bearer "+renewed {
			t.Fatal("a renewal of the run the slot was restarted with was not kept")
		}
	})
}

// A grant whose chat stops, or whose slot starts deleting, after its checks and before its record
// writes nothing and is refused; with neither, the same held grant is answered.
func TestMacGrantOverlappingAStopWritesNothing(t *testing.T) {
	for _, c := range []struct {
		name  string
		apply func(r *aiRig)
	}{
		{"the chat stops", func(r *aiRig) { r.setChat(t, func(c *SlotSamTools) { c.Stopped = true }) }},
		{"the slot starts deleting", func(r *aiRig) { _ = r.slots.change("WS1", func(s *Slot) { s.Deleting = true }) }},
		{"control: nothing changes", func(*aiRig) {}},
	} {
		t.Run(c.name, func(t *testing.T) {
			r := newAIRig(t)
			aiRouteBeforeRecord = func() { c.apply(r) }
			t.Cleanup(func() { aiRouteBeforeRecord = func() {} })
			grant, err := r.ask(t, "S1", samtools.MachineRouteModels, r.upstream.URL+"/ai/v1")
			recorded := r.slots.get("WS1").SamTools["S1"].AIRoute.Key
			if c.name == "control: nothing changes" {
				if err != nil || grant.Key == "" || grant.Key != recorded {
					t.Fatalf("control: the held grant was not answered: %v", err)
				}
				return
			}
			var refused *samtools.MachineRouteRefusal
			if !errors.As(err, &refused) || refused.Status != http.StatusConflict || refused.Reason != samtools.MachineRouteChatChanged ||
				grant.Key != "" || recorded != "" {
				t.Fatalf("a grant overlapping the change was not refused as a changed chat: %v", err)
			}
		})
	}
}

// A restart's token is kept only when its run is not older than the one recorded, so a restart that
// arrives late cannot put back a retired token.
func TestMacRestartKeepsOnlyANewerRunsToken(t *testing.T) {
	r := newAIRig(t)
	grant := r.modelRoute(t, "S1")
	r.sam.answers = map[string]any{"/api/workspaces/WS1/mcp-token/rotate": map[string]string{"token": "rotated"}}
	restart := func(run, token string) {
		t.Helper()
		if w := call(r.http, "POST", "/workspaces/WS1/restart", r.sam.management(t, "NODE1", "WS1", "user1"), route("WS1"),
			map[string]string{"evictionGeneration": run, "callbackToken": token}); w.Code != http.StatusOK {
			t.Fatalf("restart: %d %s", w.Code, w.Body)
		}
	}
	restart(secondRun, "cb-second")
	if got := r.sends(t, grant); got != "Bearer cb-second" {
		t.Fatalf("the newer run's token was not kept: %q", got)
	}
	restart(firstRun, "cb-first")
	if got := r.sends(t, grant); got != "Bearer cb-second" || r.slots.get("WS1").Generation != secondRun {
		t.Fatalf("a late restart of an older run replaced the kept token: %q", got)
	}
	// Control: the same run sent again (SAM repeating a call whose answer it lost) is kept.
	restart(secondRun, "cb-second-again")
	if got := r.sends(t, grant); got != "Bearer cb-second-again" {
		t.Fatalf("a repeated restart of the recorded run was not kept: %q", got)
	}
}

// Two grants for one chat at once end with one key, and both agents hold it.
func TestMacConcurrentGrantsShareOneKey(t *testing.T) {
	r := newAIRig(t)
	first, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	aiRouteBeforeRecord = func() {
		held := false
		once.Do(func() { held = true })
		if held {
			close(first)
			<-release // the first grant waits here while the second completes
		}
	}
	t.Cleanup(func() { aiRouteBeforeRecord = func() {} })
	var held samtools.MachineRouteGrant
	done := make(chan struct{})
	go func() {
		defer close(done)
		held, _ = r.ask(t, "S1", samtools.MachineRouteModels, r.upstream.URL+"/ai/v1")
	}()
	<-first
	other := r.modelRoute(t, "S1")
	close(release)
	<-done
	recorded := r.slots.get("WS1").SamTools["S1"].AIRoute.Key
	if held.Key == "" || held.Key != other.Key || other.Key != recorded {
		t.Fatal("two concurrent grants gave the chat's agents different keys")
	}
	r.sends(t, held)
}

// A redelivery of the chat's tools that overlaps a grant keeps the granted key.
func TestMacRedeliveryKeepsAKeyGrantedWhileItsListenerOpened(t *testing.T) {
	r := newAIRig(t)
	launcher := r.launcher
	calls := 0
	var grant samtools.MachineRouteGrant
	launcher.changeNamespace = func(string) {
		calls++
		if calls == 2 { // the redelivery's check after its listener opened
			grant = r.modelRoute(t, "S1")
		}
	}
	if code, _ := r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(r.upstream.URL+"/mcp")); code != http.StatusOK {
		t.Fatalf("redelivery: %d", code)
	}
	launcher.changeNamespace = nil
	if grant.Key == "" {
		t.Fatal("no grant overlapped the redelivery")
	}
	if code := callWith(t, grant.URL+"/responses", map[string]string{"Authorization": "Bearer " + grant.Key}); code != http.StatusOK {
		t.Fatalf("the key granted during the redelivery was lost: %d", code)
	}
}

// The route refuses calls for a stopped chat, a deleting slot, while the packet filter is down, and a
// renewal for a chat granted a model route only. The record can say so while the listener is still
// open (it closes after), so the route checks the record at every call. Each case has its owner path.
func TestMacAIRouteRefusesOnTheRecord(t *testing.T) {
	cases := []struct {
		name  string
		apply func(r *aiRig)
		undo  func(r *aiRig)
	}{
		{"a stopped chat", func(r *aiRig) { r.setChat(t, func(c *SlotSamTools) { c.Stopped = true }) },
			func(r *aiRig) { r.setChat(t, func(c *SlotSamTools) { c.Stopped = false }) }},
		{"a deleting slot", func(r *aiRig) { _ = r.slots.change("WS1", func(s *Slot) { s.Deleting = true }) },
			func(r *aiRig) { _ = r.slots.change("WS1", func(s *Slot) { s.Deleting = false }) }},
		{"the packet filter down", func(r *aiRig) { r.slots.samTools.unguarded.Store(true) },
			func(r *aiRig) { r.slots.samTools.unguarded.Store(false) }},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			r := newAIRig(t)
			grant := r.modelRoute(t, "S1")
			r.sends(t, grant) // owner path
			c.apply(r)
			before := r.upstream.count()
			if code := callWith(t, grant.URL+"/responses", map[string]string{"Authorization": "Bearer " + grant.Key}); code == http.StatusOK || r.upstream.count() != before {
				t.Fatalf("a call reached SAM: %d", code)
			}
			c.undo(r)
			r.sends(t, grant) // the same call is carried again
		})
	}
	t.Run("a renewal on a model route", func(t *testing.T) {
		r := newAIRig(t)
		r.modelRoute(t, "S1")
		segment := r.slots.get("WS1").SamTools["S1"].AIRoute.RefreshPath
		url := r.slots.chatListener("WS1", "S1").CodexRefreshURLAt(segment)
		before := r.upstream.count()
		if code := callWith(t, url, nil); code == http.StatusOK || r.upstream.count() != before {
			t.Fatalf("a renewal on a model route reached SAM: %d", code)
		}
		// Owner path: once the chat's agent renews through SAM, the same address is carried.
		renewal, err := r.ask(t, "S1", samtools.MachineRouteCodexRenewal, "")
		if err != nil || !strings.HasSuffix(renewal.URL, segment) {
			t.Fatalf("renewal route: %v", err)
		}
		if code := callWith(t, url, nil); code != http.StatusOK {
			t.Fatalf("a renewal on a renewal route: %d", code)
		}
	})
}

func (r *aiRig) setChat(t *testing.T, edit func(*SlotSamTools)) {
	t.Helper()
	if err := r.slots.change("WS1", func(s *Slot) {
		chat := s.SamTools["S1"]
		edit(&chat)
		s.SamTools["S1"] = chat
	}); err != nil {
		t.Fatal(err)
	}
}

// The renewal segment admits the caller, so the reports of refused renewals never name it, nor the
// segment another caller presented.
func TestMacRenewalRefusalsDoNotShowTheSegment(t *testing.T) {
	r := newAIRig(t)
	renewal, err := r.ask(t, "S1", samtools.MachineRouteCodexRenewal, "")
	if err != nil {
		t.Fatal(err)
	}
	segment := r.slots.get("WS1").SamTools["S1"].AIRoute.RefreshPath
	proxy := r.slots.chatListener("WS1", "S1")
	const presented = "fixture-presented-segment"
	if code := callWith(t, proxy.CodexRefreshURLAt(presented), nil); code != http.StatusUnauthorized {
		t.Fatalf("another segment: %d", code)
	}
	if code := callWith(t, proxy.CodexRefreshURL(), nil); code != http.StatusUnauthorized {
		t.Fatalf("no segment: %d", code)
	}
	r.setChat(t, func(c *SlotSamTools) { c.Stopped = true })
	if code := callWith(t, renewal.URL, nil); code == http.StatusOK {
		t.Fatal("a renewal on a stopped chat was carried")
	}
	reports := r.reports(t, "")
	if len(r.reports(t, "sam_tools_ai_wrong_renewal_path:")) != 1 || len(r.reports(t, "sam_tools_ai_no_renewal_path:")) != 1 {
		t.Fatalf("control: the refusals were not reported (%d reports)", len(reports))
	}
	raw, _ := json.Marshal(reports)
	if strings.Contains(string(raw), segment) || strings.Contains(string(raw), presented) || strings.Contains(string(raw), samtools.CodexRefreshPath+"/") {
		t.Fatal("a report names the renewal path or a segment")
	}
}
