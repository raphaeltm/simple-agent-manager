package machine

import (
	"context"
	"net/http"
	"strings"
	"testing"
	"time"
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
