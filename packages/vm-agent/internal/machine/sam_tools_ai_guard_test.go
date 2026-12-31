package machine

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"

	"github.com/workspace/vm-agent/internal/samtools"
)

// unsignedToken is shaped as SAM's workspace credential, under the key ID of SAM's signing key, with a
// signature SAM never made: the key is found and the signature fails.
func unsignedToken(t *testing.T, workspace, generation string, exp time.Time) string {
	t.Helper()
	claims := map[string]any{"iss": "x", "aud": "workspace-callback", "sub": workspace, "workspace": workspace,
		"type": "callback", "scope": "workspace", "exp": exp.Unix(), "cgen": generation}
	payload, err := json.Marshal(claims)
	if err != nil {
		t.Fatal(err)
	}
	header := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"RS256","kid":"k","typ":"JWT"}`))
	return header + "." + base64.RawURLEncoding.EncodeToString(payload) + ".c2ln"
}

// sends is the credential a model call through the chat's route reaches SAM with.
func (r *aiRig) sends(t *testing.T, grant samtools.MachineRouteGrant) string {
	t.Helper()
	if code := callWith(t, grant.URL+"/responses", map[string]string{"Authorization": "Bearer " + grant.Key}); code != http.StatusOK {
		t.Fatalf("model call: %d", code)
	}
	return r.upstream.last()
}

// handOver hands token over as the slot's agent does (samtools.HandOverWorkspaceToken): through the
// real client and broker, with the slot's secret. It returns the refusal's reason, or "".
func (r *aiRig) handOver(t *testing.T, token string) string {
	t.Helper()
	err := samtools.HandOverWorkspaceToken(context.Background(), &http.Client{Timeout: 5 * time.Second},
		r.brokers.URL+"/slots/WS1", r.slots.get("WS1").Secret, token)
	var refused *samtools.MachineTokenRefusal
	switch {
	case err == nil:
		return ""
	case errors.As(err, &refused):
		return refused.Reason
	default:
		t.Fatalf("hand-over: %v", err)
		return ""
	}
}

// The machine keeps a handed-over credential only when SAM signed it for this workspace, it belongs to
// the kept copy's generation or the run SAM restarted the slot with, and it expires later. The slot's
// side is shared with the chat's coding agent, so a credential it made up is refused however its
// claims read: it could otherwise replace the real credential with one no real credential could
// replace again.
func TestMacKeptCredentialFollowsHandedOverCredentials(t *testing.T) {
	const gen, retired = "gen-current", "gen-retired"
	t.Run("refusals, then a later credential of the kept generation", func(t *testing.T) {
		r := newAIRig(t)
		grant := r.modelRoute(t, "S1")
		kept := r.sam.callback(t, "WS1", gen, 2*time.Hour)
		if err := r.slots.change("WS1", func(s *Slot) { s.CallbackToken = kept }); err != nil {
			t.Fatal(err)
		}
		nodeScoped := jwt.NewWithClaims(jwt.SigningMethodRS256, jwt.MapClaims{"iss": r.sam.URL, "aud": "workspace-callback",
			"sub": "WS1", "workspace": "WS1", "type": "callback", "scope": "node", "cgen": gen,
			"iat": time.Now().Unix(), "exp": time.Now().Add(5 * time.Hour).Unix()})
		nodeScoped.Header["kid"] = "k"
		nodeToken, err := nodeScoped.SignedString(r.sam.key)
		if err != nil {
			t.Fatal(err)
		}
		// A key ID the machine has not fetched: it cannot check the credential, refuses to keep it, and
		// says so in a way the slot's agent retries (503, not final).
		unknownKey, err := rsa.GenerateKey(rand.Reader, 2048)
		if err != nil {
			t.Fatal(err)
		}
		unknown := jwt.NewWithClaims(jwt.SigningMethodRS256, jwt.MapClaims{"iss": r.sam.URL, "aud": "workspace-callback",
			"sub": "WS1", "workspace": "WS1", "type": "callback", "scope": "workspace", "cgen": gen,
			"iat": time.Now().Unix(), "exp": time.Now().Add(5 * time.Hour).Unix()})
		unknown.Header["kid"] = "k-not-fetched"
		unknownToken, err := unknown.SignedString(unknownKey)
		if err != nil {
			t.Fatal(err)
		}
		for _, c := range []struct{ name, token, reason string }{
			{"made up, far-future expiry", unsignedToken(t, "WS1", gen, time.Now().AddDate(10, 0, 0)), samtools.MachineTokenNotSigned},
			{"another workspace's", r.sam.callback(t, "WS2", gen, 5*time.Hour), samtools.MachineTokenNotSigned},
			{"node scope", nodeToken, samtools.MachineTokenNotSigned},
			{"expired", r.sam.callback(t, "WS1", gen, -time.Minute), samtools.MachineTokenNotSigned},
			{"not a token", "not-a-token", samtools.MachineTokenNotSigned},
			{"a key the machine cannot check with", unknownToken, samtools.MachineTokenNotCheckable},
			{"a retired generation", r.sam.callback(t, "WS1", retired, 5*time.Hour), samtools.MachineTokenOtherRun},
			{"no generation", r.sam.callback(t, "WS1", "", 5*time.Hour), samtools.MachineTokenOtherRun},
			{"an earlier expiry", r.sam.callback(t, "WS1", gen, 90*time.Minute), samtools.MachineTokenNotNewer},
		} {
			if got := r.handOver(t, c.token); got != c.reason {
				t.Errorf("%s: refused with %q, want %q", c.name, got, c.reason)
			}
			if got := r.sends(t, grant); got != "Bearer "+kept {
				t.Errorf("%s: the kept copy was replaced", c.name)
			}
		}
		if got := r.handOver(t, kept); got != "" {
			t.Fatalf("handing over the kept copy again was refused: %s", got)
		}
		next := r.sam.callback(t, "WS1", gen, 3*time.Hour)
		if got := r.handOver(t, next); got != "" {
			t.Fatalf("control: a later credential of the kept generation was refused: %s", got)
		}
		if got := r.sends(t, grant); got != "Bearer "+next {
			t.Fatal("control: a later credential of the kept generation was not kept")
		}
	})
	t.Run("the run SAM restarted the slot with", func(t *testing.T) {
		r := newAIRig(t)
		grant := r.modelRoute(t, "S1")
		created := r.sam.callback(t, "WS1", "gen-created", time.Hour)
		if err := r.slots.change("WS1", func(s *Slot) {
			s.Generation = secondRun
			s.CallbackToken = created
		}); err != nil {
			t.Fatal(err)
		}
		if got := r.handOver(t, r.sam.callback(t, "WS1", firstRun, 5*time.Hour)); got != samtools.MachineTokenOtherRun {
			t.Fatalf("a credential of neither generation: %q", got)
		}
		renewed := r.sam.callback(t, "WS1", secondRun, 2*time.Hour)
		if got := r.handOver(t, renewed); got != "" {
			t.Fatalf("a credential of the recorded run was refused: %s", got)
		}
		if got := r.sends(t, grant); got != "Bearer "+renewed {
			t.Fatal("a credential of the recorded run was not kept")
		}
	})
	// A repeat or a refusal is answered without rewriting the slot's record, which is written under the
	// lock every chat's AI call takes; a kept credential is written.
	t.Run("only a kept credential rewrites the record", func(t *testing.T) {
		r := newAIRig(t)
		kept := r.sam.callback(t, "WS1", gen, 2*time.Hour)
		if err := r.slots.change("WS1", func(s *Slot) { s.CallbackToken = kept }); err != nil {
			t.Fatal(err)
		}
		written := func() time.Time {
			info, err := os.Stat(r.layout.SlotFile("WS1"))
			if err != nil {
				t.Fatal(err)
			}
			return info.ModTime()
		}
		before := written()
		time.Sleep(20 * time.Millisecond)
		for _, token := range []string{kept, r.sam.callback(t, "WS1", gen, time.Hour), r.sam.callback(t, "WS1", retired, 5*time.Hour)} {
			r.handOver(t, token)
		}
		if !written().Equal(before) {
			t.Fatal("a repeat or a refused credential rewrote the slot's record")
		}
		if got := r.handOver(t, r.sam.callback(t, "WS1", gen, 3*time.Hour)); got != "" {
			t.Fatalf("control: a later credential was refused: %s", got)
		}
		if written().Equal(before) {
			t.Fatal("control: a kept credential did not rewrite the slot's record")
		}
	})
	t.Run("only the slot's own secret hands over", func(t *testing.T) {
		r := newAIRig(t)
		if w := call(r.broker, "POST", "/slots/WS1"+samtools.MachineWorkspaceTokenPath, "not-the-secret", nil,
			samtools.MachineTokenHandOver{Token: r.sam.callback(t, "WS1", "", time.Hour)}); w.Code != http.StatusUnauthorized {
			t.Fatalf("a hand-over without the slot's secret: %d", w.Code)
		}
	})
}

// The AI route names a credential that has expired by the machine's clock in the node's log, once,
// and still lets SAM decide; a newer credential handed over resolves the report.
func TestAIRouteNamesAnExpiredCredential(t *testing.T) {
	forEachAIRig(t, func(t *testing.T, r *aiRig) {
		grant := r.modelRoute(t, "S1")
		stale := unsignedToken(t, "WS1", "gen-current", time.Now().Add(-time.Minute))
		if err := r.slots.change("WS1", func(s *Slot) { s.CallbackToken = stale }); err != nil {
			t.Fatal(err)
		}
		for range 2 {
			if got := r.sends(t, grant); got != "Bearer "+stale {
				t.Fatal("the request did not reach SAM with the kept credential")
			}
		}
		eventually(t, "the expired credential is reported", func() bool { return len(r.reports(t, workspaceTokenExpired)) == 1 })
		fresh := r.sam.callback(t, "WS1", "gen-current", time.Hour)
		if got := r.handOver(t, fresh); got != "" {
			t.Fatalf("a current credential was refused: %s", got)
		}
		eventually(t, "the report is resolved", func() bool { return len(r.reports(t, workspaceTokenExpired)) == 2 })
		if got := r.sends(t, grant); got != "Bearer "+fresh {
			t.Fatal("the current credential is not used")
		}
	})
}

// A restart writes a current credential into the record directly; the slot's agent then hands the
// same credential over. That repeat writes nothing, and it resolves the open expired report.
func TestRepeatOfACurrentCredentialResolvesTheExpiredReport(t *testing.T) {
	forEachAIRig(t, func(t *testing.T, r *aiRig) {
		grant := r.modelRoute(t, "S1")
		stale := unsignedToken(t, "WS1", "gen-current", time.Now().Add(-time.Minute))
		if err := r.slots.change("WS1", func(s *Slot) { s.CallbackToken = stale }); err != nil {
			t.Fatal(err)
		}
		r.sends(t, grant)
		eventually(t, "the expired credential is reported", func() bool { return len(r.reports(t, workspaceTokenExpired)) == 1 })
		fresh := r.sam.callback(t, "WS1", "gen-current", time.Hour)
		if err := r.slots.change("WS1", func(s *Slot) { s.CallbackToken = fresh }); err != nil {
			t.Fatal(err)
		}
		if got := r.handOver(t, fresh); got != "" {
			t.Fatalf("a repeat of the kept credential was refused: %s", got)
		}
		eventually(t, "the report is resolved", func() bool { return len(r.reports(t, workspaceTokenExpired)) == 2 })
		if got := r.sends(t, grant); got != "Bearer "+fresh {
			t.Fatal("the current credential is not used")
		}
	})
}

// A credential the record could not take is refused with a status the slot's agent retries, and the
// retry writes it: it is not answered as a repeat of a credential that was never recorded.
func TestUnrecordedCredentialIsWrittenByTheRetry(t *testing.T) {
	forEachAIRig(t, func(t *testing.T, r *aiRig) {
		grant := r.modelRoute(t, "S1")
		kept := r.sam.callback(t, "WS1", "gen-current", time.Hour)
		if err := r.slots.change("WS1", func(s *Slot) { s.CallbackToken = kept }); err != nil {
			t.Fatal(err)
		}
		renewed := r.sam.callback(t, "WS1", "gen-current", 2*time.Hour)
		dir := filepath.Dir(r.slots.layout.SlotFile("WS1"))
		if err := os.Chmod(dir, 0o500); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(dir, 0o700) })
		if got := r.handOver(t, renewed); got != samtools.MachineTokenNotKept {
			t.Fatalf("a hand-over whose record write failed was answered %q", got)
		}
		if got := r.sends(t, grant); got != "Bearer "+kept {
			t.Fatal("the route uses a credential the record does not hold")
		}
		if err := os.Chmod(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		if got := r.handOver(t, renewed); got != "" {
			t.Fatalf("the retry was refused: %s", got)
		}
		var onDisk Slot
		if raw, err := os.ReadFile(r.slots.layout.SlotFile("WS1")); err != nil || json.Unmarshal(raw, &onDisk) != nil {
			t.Fatalf("read the record: %v", err)
		}
		if onDisk.CallbackToken != renewed {
			t.Fatal("the retry was answered without writing the record")
		}
		if got := r.sends(t, grant); got != "Bearer "+renewed {
			t.Fatal("the recorded credential is not used")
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
func TestRestartKeepsOnlyANewerRunsToken(t *testing.T) {
	forEachAIRig(t, func(t *testing.T, r *aiRig) {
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
	})
}

// SAM moves a workspace to a new run in its own database before it tells the machine. A credential
// of the new run that reaches the slot's agent in that gap (a checkpoint's, say) is refused as another
// run's, and the route keeps the old one; once the restart is recorded the new run's credentials are
// kept again.
func TestNewRunsCredentialIsKeptOnlyOnceTheRestartIsRecorded(t *testing.T) {
	forEachAIRig(t, func(t *testing.T, r *aiRig) {
		grant := r.modelRoute(t, "S1")
		r.sam.answers = map[string]any{"/api/workspaces/WS1/mcp-token/rotate": map[string]string{"token": "rotated"}}
		kept := r.sam.callback(t, "WS1", firstRun, time.Hour)
		if err := r.slots.change("WS1", func(s *Slot) { s.Generation, s.CallbackToken = firstRun, kept }); err != nil {
			t.Fatal(err)
		}
		early := r.sam.callback(t, "WS1", secondRun, 5*time.Hour)
		if got := r.handOver(t, early); got != samtools.MachineTokenOtherRun {
			t.Fatalf("a credential of a run the machine has not recorded was answered %q", got)
		}
		if got := r.sends(t, grant); got != "Bearer "+kept {
			t.Fatal("the route took a credential of a run the machine has not recorded")
		}
		restarted := r.sam.callback(t, "WS1", secondRun, 2*time.Hour)
		if w := call(r.http, "POST", "/workspaces/WS1/restart", r.sam.management(t, "NODE1", "WS1", "user1"), route("WS1"),
			map[string]string{"evictionGeneration": secondRun, "callbackToken": restarted}); w.Code != http.StatusOK {
			t.Fatalf("restart: %d %s", w.Code, w.Body)
		}
		if got := r.sends(t, grant); got != "Bearer "+restarted {
			t.Fatal("the restart's credential was not kept")
		}
		if got := r.handOver(t, early); got != "" {
			t.Fatalf("a later credential of the recorded run was refused: %s", got)
		}
		if got := r.sends(t, grant); got != "Bearer "+early {
			t.Fatal("the recorded run's later credential is not used")
		}
	})
}

// Two grants for one chat at once end with one key, and both agents hold it.
func TestConcurrentGrantsShareOneKey(t *testing.T) {
	forEachAIRig(t, func(t *testing.T, r *aiRig) {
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
	})
}

// A redelivery of the chat's tools that overlaps a grant keeps the granted key.
func TestRedeliveryKeepsAKeyGrantedWhileItsListenerOpened(t *testing.T) {
	forEachAIRig(t, func(t *testing.T, r *aiRig) {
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
	})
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
func TestRenewalRefusalsDoNotShowTheSegment(t *testing.T) {
	forEachAIRig(t, func(t *testing.T, r *aiRig) {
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
	})
}
