package machine

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/samtools"
)

// Rollout: a slot's agent learns whether it has the local AI route from its environment, which is
// written when the slot starts. A slot started before this machine carried the route keeps the
// direct key its agent started with until the slot starts again; the next start tells it about the
// route, and the route then carries its chat's model calls.
func TestAIRouteReachesAnOldSlotOnlyAtItsNextStart(t *testing.T) {
	l := &stubLauncher{shields: true, noAIRoute: true}
	r := newRig(t, l)
	upstream := newMCPUpstream(t)
	r.slots.samTools.config.Transport = upstream.Client().Transport
	if w := r.create(t, "WS1"); w.Code != http.StatusAccepted {
		t.Fatalf("create: %d %s", w.Code, w.Body)
	}
	r.runs(t, "WS1")
	startedIn := l.namespaceOf("WS1")
	if flag := slotAIRouteFlag(t, r, "WS1"); flag != "0" {
		t.Fatalf("a slot started without the route was told %s=%q", config.EnvSlotAIRoute, flag)
	}
	_, got := r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(upstream.URL+"/mcp"))
	if samEntry(t, got) == nil {
		t.Fatal("S1 got no SAM tools entry")
	}
	brokers := httptest.NewServer(r.broker)
	defer brokers.Close()
	ask := func() (samtools.MachineRouteGrant, error) {
		return samtools.RequestMachineRoute(context.Background(), &http.Client{Timeout: 5 * time.Second},
			brokers.URL+"/slots/WS1", r.slots.get("WS1").Secret,
			samtools.MachineRouteRequest{SessionID: "S1", Use: samtools.MachineRouteModels, Base: upstream.URL + "/ai/v1"})
	}
	var refused *samtools.MachineRouteRefusal
	if _, err := ask(); !errors.As(err, &refused) || refused.Reason != samtools.MachineRouteNotOffered {
		t.Fatalf("route before the update: %v", err)
	}

	// The machine now carries the route: the updated service starts as a new process, adopts the
	// running slot and keeps it, as after an update. None of that may restart the slot or rewrite its
	// environment, so its agent keeps what it started with.
	l.noAIRoute = false
	r.slots.closeSamTools("WS1") // what the old process took with it
	next := newSlotManager(r.layout, r.slots.cp, r.launcher)
	next.samTools.config.Transport = upstream.Client().Transport
	if err := next.adopt(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { next.closeSamTools("WS1") })
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { next.keep(ctx); close(done) }()
	// Liveness: the updated service did take the slot over, since it reopened the chat's SAM tools.
	tools := samEntry(t, got)["url"].(string)
	eventually(t, "the updated service reopens the chat's SAM tools", func() bool {
		res, err := (&http.Client{Timeout: 2 * time.Second}).Post(tools, "application/json",
			strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"tools/list"}`))
		if err != nil {
			return false
		}
		res.Body.Close()
		return res.StatusCode == http.StatusOK
	})
	cancel()
	<-done
	if l.namespaceOf("WS1") != startedIn {
		t.Fatal("the updated service restarted the running slot")
	}
	if flag := slotAIRouteFlag(t, r, "WS1"); flag != "0" {
		t.Fatalf("the updated service changed the running slot's environment to %s=%q", config.EnvSlotAIRoute, flag)
	}
	nextBrokers := httptest.NewServer(&broker{cp: next.cp, slots: next, verify: r.broker.(*broker).verify})
	defer nextBrokers.Close()
	ask = func() (samtools.MachineRouteGrant, error) {
		return samtools.RequestMachineRoute(context.Background(), &http.Client{Timeout: 5 * time.Second},
			nextBrokers.URL+"/slots/WS1", next.get("WS1").Secret,
			samtools.MachineRouteRequest{SessionID: "S1", Use: samtools.MachineRouteModels, Base: upstream.URL + "/ai/v1"})
	}

	// The slot's next start tells its agent about the route, and the route works.
	if err := l.Stop(context.Background(), "WS1"); err != nil {
		t.Fatal(err)
	}
	if err := next.settleSlot(context.Background(), "WS1"); err != nil {
		t.Fatal(err)
	}
	if l.namespaceOf("WS1") == startedIn {
		t.Fatal("the slot did not start again")
	}
	if flag := slotAIRouteFlag(t, r, "WS1"); flag != "1" {
		t.Fatalf("the slot's next start told its agent %s=%q", config.EnvSlotAIRoute, flag)
	}
	grant, err := ask()
	if err != nil {
		t.Fatalf("route after the next start: %v", err)
	}
	if code := callWith(t, grant.URL+"/responses", map[string]string{"Authorization": "Bearer " + grant.Key}); code != http.StatusOK {
		t.Fatalf("model call after the next start: %d", code)
	}
	if upstream.last() != "Bearer cb-WS1" || upstream.lastPath() != "/ai/v1/responses" {
		t.Fatalf("model call reached SAM as %q at %q", upstream.last(), upstream.lastPath())
	}
}

// slotAIRouteFlag reads the AI route flag from the environment file the slot's last start wrote.
func slotAIRouteFlag(t *testing.T, r *rig, workspace string) string {
	t.Helper()
	raw, err := os.ReadFile(r.layout.SlotEnv(workspace))
	if err != nil {
		t.Fatal(err)
	}
	for _, line := range strings.Split(string(raw), "\n") {
		if value, ok := strings.CutPrefix(line, config.EnvSlotAIRoute+"="); ok {
			return value
		}
	}
	return ""
}
