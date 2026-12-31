package machine

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/samtools"
)

// In an own Linux slot the chat's listener lives in the container's network, so a container start
// and a restart of this service both close it and open it again. The chat's AI route lives in the
// slot record, not in the listener: its address and key keep working afterwards, and the agent's
// next start is handed the same ones.

func TestAIRouteSurvivesTheSlotStartingAgain(t *testing.T) {
	r := newAIRigOn(t, toolsRig)
	grant := r.modelRoute(t, "S1")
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
	if got := callWith(t, grant.URL+"/responses", map[string]string{"Authorization": "Bearer " + grant.Key}); got != http.StatusOK {
		t.Fatalf("model call after the start: %d", got)
	}
	if r.upstream.last() != "Bearer cb-WS1" || r.upstream.lastPath() != "/ai/v1/responses" {
		t.Fatalf("model call after the start reached SAM as %q at %q", r.upstream.last(), r.upstream.lastPath())
	}
	if again := r.modelRoute(t, "S1"); again.Key != grant.Key || again.URL != grant.URL {
		t.Fatal("the agent's next start got another key or address")
	}
	// Control: the key still opens nothing but its own chat's AI paths.
	if got := callWith(t, grant.URL+"/responses", map[string]string{"Authorization": "Bearer not-the-key"}); got != http.StatusUnauthorized {
		t.Fatalf("a wrong key after the start: %d", got)
	}
}

func TestAIRouteSurvivesTheServiceRestarting(t *testing.T) {
	r := newAIRigOn(t, toolsRig)
	grant := r.modelRoute(t, "S1")
	r.slots.closeSamTools("WS1") // what the old process took with it
	if callStatus(grant.URL+"/responses", grant.Key) == http.StatusOK {
		// The listener is closed, so the call cannot have reached it; a 200 means the test is not
		// looking at the listener it thinks it is.
		t.Fatal("the closed listener still answered")
	}

	next := newSlotManager(r.layout, r.slots.cp, r.launcher)
	next.samTools.config.Transport = r.upstream.Client().Transport
	if err := next.adopt(); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { next.keep(ctx); close(done) }()
	t.Cleanup(func() { cancel(); <-done; next.closeSamTools("WS1") })
	eventually(t, "the chat's AI route is back", func() bool {
		return callStatus(grant.URL+"/responses", grant.Key) == http.StatusOK && r.upstream.last() == "Bearer cb-WS1"
	})
	if r.upstream.lastPath() != "/ai/v1/responses" {
		t.Fatalf("model call after the restart reached %q", r.upstream.lastPath())
	}
}

// callStatus makes a model call with key and returns its status, or 0 when nothing answered.
func callStatus(url, key string) int {
	req, _ := http.NewRequest(http.MethodPost, url, strings.NewReader(`{}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+key)
	res, err := (&http.Client{Timeout: 2 * time.Second}).Do(req)
	if err != nil {
		return 0
	}
	res.Body.Close()
	return res.StatusCode
}

// Sleep and wake: a sleeping chat's slot record and listeners go with its workspace, so its route
// stops reaching SAM. The woken chat's next workspace is delivered again and gets a route of its own,
// which carries the new workspace's credential.
func TestAIRouteEndsWithSleepAndComesBackAfterTheWake(t *testing.T) {
	forEachAIRig(t, func(t *testing.T, r *aiRig) {
		old := r.modelRoute(t, "S1")
		r.sleep(t, "WS1")
		before := r.upstream.count()
		if callStatus(old.URL+"/responses", old.Key) == http.StatusOK || r.upstream.count() != before {
			t.Fatal("the sleeping chat's route still reached SAM")
		}

		r.wake(t, "WS2", "WS1", "proj-WS1")
		r.runs(t, "WS2")
		_, got := r.deliverTo(t, "WS2", sessionBody(r.upstream.URL+"/mcp"))
		if samEntry(t, got) == nil {
			t.Fatal("the woken chat got no SAM tools entry")
		}
		grant, err := samtools.RequestMachineRoute(context.Background(), &http.Client{Timeout: 5 * time.Second},
			r.brokers.URL+"/slots/WS2", r.slots.get("WS2").Secret,
			samtools.MachineRouteRequest{SessionID: "S1", Use: samtools.MachineRouteModels, Base: r.upstream.URL + "/ai/v1"})
		if err != nil {
			t.Fatalf("route after the wake: %v", err)
		}
		if grant.Key == old.Key {
			t.Fatal("the woken chat kept the sleeping workspace's key")
		}
		if code := callWith(t, grant.URL+"/responses", map[string]string{"Authorization": "Bearer " + grant.Key}); code != http.StatusOK {
			t.Fatalf("model call after the wake: %d", code)
		}
		// The wake's workspace credential (rig.wake sends "cb"), never the sleeping one's.
		if r.upstream.last() != "Bearer cb" || r.upstream.lastPath() != "/ai/v1/responses" {
			t.Fatalf("model call after the wake reached SAM as %q at %q", r.upstream.last(), r.upstream.lastPath())
		}
	})
}

// A chat whose listener could not reopen (its port held by something else after a container start)
// is still recorded but has no listener: the route is refused with a reason the slot's agent turns
// into a readable sentence (machine_route_unavailable in acp), and the old grant reaches nothing.
func TestAIRouteIsRefusedForARecordedChatWithoutAListener(t *testing.T) {
	forEachAIRig(t, func(t *testing.T, r *aiRig) {
		old := r.modelRoute(t, "S1") // control: the open chat gets its route
		r.slots.closeSamTools("WS1")
		before := r.upstream.count()
		_, err := r.ask(t, "S1", samtools.MachineRouteModels, r.upstream.URL+"/ai/v1")
		var refused *samtools.MachineRouteRefusal
		if !errors.As(err, &refused) || refused.Reason != samtools.MachineRouteChatNotOpen {
			t.Fatalf("route for a chat without a listener: %v", err)
		}
		if callStatus(old.URL+"/responses", old.Key) == http.StatusOK || r.upstream.count() != before {
			t.Fatal("a call reached SAM with no listener open")
		}
	})
}
