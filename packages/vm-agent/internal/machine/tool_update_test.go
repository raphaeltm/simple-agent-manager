package machine

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/sysinfo"
)

const (
	tokenPath  = "/api/machines/NODE1/token"
	startPath  = "/api/machines/NODE1/tool-updates/UPDATE1/start"
	finishPath = "/api/machines/NODE1/tool-updates/UPDATE1/finish"
)

// unit stands in for the systemd unit that does an update.
type unit struct {
	mu     sync.Mutex
	tools  []string
	active bool
	fail   error
}

func (u *unit) runs(context.Context) bool {
	u.mu.Lock()
	defer u.mu.Unlock()
	return u.active
}

func (u *unit) started() int {
	u.mu.Lock()
	defer u.mu.Unlock()
	return len(u.tools)
}

func (u *unit) end() {
	u.mu.Lock()
	defer u.mu.Unlock()
	u.active = false
}

func (u *unit) on(m *slotManager, host *fakeHost) {
	m.tools.host, m.tools.every = host.tools(), 10*time.Millisecond
	m.tools.running = u.runs
	m.tools.start = func(_ context.Context, _ Layout, tool string) error {
		u.mu.Lock()
		defer u.mu.Unlock()
		if u.fail != nil {
			return u.fail
		}
		u.tools, u.active = append(u.tools, tool), true
		return nil
	}
}

// offer lets SAM hand out an update with its next answer.
func (r *rig) offer(tool string) {
	r.sam.answers = map[string]any{tokenPath: map[string]any{"callbackToken": "fresh", "agentRelease": sysinfo.Version,
		"toolUpdate": map[string]string{"id": "UPDATE1", "tool": tool}}}
}

func (r *rig) renew(t *testing.T) {
	t.Helper()
	if err := renewAndUpdate(t.Context(), r.layout, r.slots.cp, r.slots); err != nil {
		t.Fatal(err)
	}
}

func (r *rig) told(t *testing.T) (result toolResult) {
	t.Helper()
	eventually(t, "SAM hears how it ended", func() bool { return len(r.sam.calls(finishPath)) > 0 })
	call := r.sam.calls(finishPath)[0]
	if err := json.Unmarshal([]byte(call.body), &result); err != nil || call.auth != "Bearer key" {
		t.Fatalf("%+v %v", call, err)
	}
	eventually(t, "the record goes", func() bool { return !exists(r.layout.updateRecord()) })
	return result
}

func TestAnUpdateRunsOnceAndNewChatsWaitForIt(t *testing.T) {
	r, u, host := newRig(t, &stubLauncher{}), &unit{}, ubuntuHost()
	u.on(r.slots, host)
	r.create(t, "OPEN")
	eventually(t, "a chat is open", func() bool { slot := r.slots.get("OPEN"); return slot != nil && slot.HandedOver })
	eventually(t, "nothing is starting", func() bool { return r.slots.startingCount() == 0 })
	r.offer("docker")
	r.renew(t)
	r.renew(t) // SAM's answer may still name it
	if u.started() != 1 || len(r.sam.calls(startPath)) != 1 {
		t.Fatalf("started %d times, asked %d times", u.started(), len(r.sam.calls(startPath)))
	}
	if report := r.sam.calls(tokenPath)[0].body; !strings.Contains(report, `"tools":[{"id":"docker","version":"29.1.3","latest":"29.10.2","source":"docker","canUpdate":true}]`) {
		t.Errorf("SAM does not hear of the tools: %s", report)
	}

	// Restarting Docker ends the open chat, and a new one arrives.
	_ = r.launcher.Stop(t.Context(), "OPEN")
	r.slots.settle(t.Context())
	r.create(t, "NEW")
	time.Sleep(100 * time.Millisecond)
	if r.launcher.started() != 1 {
		t.Fatal("a chat started in the middle of an update")
	}
	if err := updateTool(t.Context(), r.layout, host.tools(), "docker"); err != nil {
		t.Fatal(err)
	}
	u.end()
	if result := r.told(t); result.Status != toolUpdated || result.From != "29.1.3" || result.To != "29.10.2" {
		t.Errorf("SAM was told %+v", result)
	}
	eventually(t, "the new chat starts", func() bool { slot := r.slots.get("NEW"); return slot != nil && slot.HandedOver })
	r.slots.settle(t.Context())
	if address, _ := r.launcher.Address(t.Context(), "OPEN"); address == "" {
		t.Error("the open chat did not come back")
	}
}

func TestAnUpdateSAMDoesNotConfirmNeverRuns(t *testing.T) {
	for name, test := range map[string]struct {
		tool   string
		status int
		told   string
	}{
		"expired, or taken before":         {tool: "docker", status: http.StatusConflict},
		"SAM is away":                      {tool: "docker", status: 0, told: problemInterrupted},
		"a tool that is not in the list":   {tool: "openssh", told: problemUnknownTool},
		"a command instead of a tool":      {tool: "docker; reboot", told: problemUnknownTool},
		"a tool of another kind of system": {tool: "xcode", told: problemUnknownTool},
	} {
		t.Run(name, func(t *testing.T) {
			r, u := newRig(t, &stubLauncher{}), &unit{}
			u.on(r.slots, ubuntuHost())
			r.offer(test.tool)
			if name == "SAM is away" {
				// The connection breaks: SAM may have noted the start.
				r.sam.drops = startPath
			} else if test.status != 0 {
				r.sam.setStatus(startPath, test.status)
			}
			r.renew(t)
			if test.told == "" {
				if exists(r.layout.updateRecord()) || len(r.sam.calls(finishPath)) != 0 {
					t.Error("it goes on with an update it may not have")
				}
			} else if result := r.told(t); result.Status != toolFailed || result.Problem != test.told {
				t.Errorf("%+v", result)
			}
			if u.started() != 0 {
				t.Error("it ran")
			}
			eventually(t, "chats may start again", func() bool { return r.slots.startsHeld() == nil })
		})
	}
}

func TestAnUpdateWaitsForAChatThatIsStarting(t *testing.T) {
	r, u := newRig(t, &stubLauncher{}), &unit{}
	u.on(r.slots, ubuntuHost())
	r.offer("docker")
	_, done := r.slots.beginStart(t.Context(), "WS1")
	r.renew(t)
	if len(r.sam.calls(startPath)) != 0 {
		t.Error("it took the update")
	}
	done()
	r.renew(t)
	if u.started() != 1 {
		t.Error("it forgot the update")
	}
	u.end()
	if result := r.told(t); result.Problem != problemInterrupted || result.To != "29.1.3" {
		t.Errorf("an update without a result: %+v", result)
	}
}

func TestAnUpdateOutlivesTheService(t *testing.T) {
	r, u, host := newRig(t, &stubLauncher{}), &unit{}, ubuntuHost()
	first := newSlotManager(r.layout, r.slots.cp, r.launcher)
	close(first.prepared)
	u.on(first, host)
	r.offer("docker")
	ctx, stop := context.WithCancel(t.Context())
	if err := renewAndUpdate(ctx, r.layout, first.cp, first); err != nil {
		t.Fatal(err)
	}
	stop()
	eventually(t, "the first service ends", func() bool { return first.startsHeld() == nil })
	if len(r.sam.calls(finishPath)) != 0 || !exists(r.layout.updateRecord()) {
		t.Fatal("the service gave up an update that still runs")
	}

	u.on(r.slots, host)
	r.slots.resumeToolUpdate(t.Context())
	if r.slots.startsHeld() == nil {
		t.Error("chats may start in the middle of it")
	}
	// SAM wants a new version of the service meanwhile, and it would run.
	if err := os.WriteFile(r.layout.Binary(), []byte("old"), 0o755); err != nil {
		t.Fatal(err)
	}
	r.sam.files = map[string]string{"/api/agent/download": "#!/bin/sh\necho new\n"}
	r.sam.answers = map[string]any{tokenPath: map[string]string{"callbackToken": "fresh", "agentRelease": "new"}}
	r.renew(t)
	if err := updateTool(t.Context(), r.layout, host.tools(), "docker"); err != nil {
		t.Fatal(err)
	}
	u.end()
	if result := r.told(t); result.Status != toolUpdated || u.started() != 1 {
		t.Errorf("%+v, started %d times", result, u.started())
	}
}

func TestOnlyKnownToolsHaveAnUpdate(t *testing.T) {
	layout := Layout{Root: t.TempDir()}
	host := ubuntuHost()
	for _, tool := range []string{"", "openssh", "--help", "docker "} {
		if err := updateTool(t.Context(), layout, host.tools(), tool); err == nil {
			t.Errorf("%q was updated", tool)
		}
	}
	if len(host.calls) != 0 {
		t.Errorf("it started programs: %q", host.calls)
	}
}

func TestUnknownToolsAreNotReportedAsGone(t *testing.T) {
	r, host := newRig(t, &stubLauncher{}), ubuntuHost()
	(&unit{}).on(r.slots, host)
	host.docker = ""
	r.renew(t)
	if body := r.sam.calls(tokenPath)[0].body; strings.Contains(body, "tools") {
		t.Errorf("%s", body)
	}
	if _, err := os.Stat(r.layout.updateRecord()); !errors.Is(err, os.ErrNotExist) {
		t.Error("an update without a request")
	}
}
