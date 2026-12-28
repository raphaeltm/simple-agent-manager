package machine

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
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
	eventually(t, "it starts", func() bool { return u.started() > 0 })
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
	if body := r.sam.calls(finishPath)[0].body; !strings.Contains(body, `"tools":[{"id":"docker","version":"29.10.2"`) {
		t.Errorf("SAM still has the old version: %s", body)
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
		"too many requests":                {tool: "docker", status: http.StatusTooManyRequests},
		"SAM is away":                      {tool: "docker", status: 0, told: problemInterrupted},
		"SAM fails after it noted it":      {tool: "docker", status: http.StatusBadGateway, told: problemInterrupted},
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
			eventually(t, "it asks SAM", func() bool { return len(r.sam.calls(startPath)) == 1 || r.slots.startsHeld() == nil })
			if test.told == "" {
				eventually(t, "chats may start again", func() bool { return r.slots.startsHeld() == nil })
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
	if _, ok := r.slots.holdStarts(); ok || len(r.sam.calls(startPath)) != 0 {
		t.Error("it took the update")
	}
	done()
	r.renew(t)
	eventually(t, "it remembers the update", func() bool { return u.started() == 1 })
	u.end()
	if result := r.told(t); result.Problem != problemInterrupted || result.To != "29.1.3" {
		t.Errorf("an update without a result: %+v", result)
	}
}

// Chats that were open come back after a restart of the machine, and need Docker for that.
func TestAnUpdateWaitsForChatsThatComeBack(t *testing.T) {
	r, u := newRig(t, &stubLauncher{}), &unit{}
	u.on(r.slots, ubuntuHost())
	r.offer("docker")
	ended, ok := r.slots.beginRestart()
	if !ok {
		t.Fatal("a chat may not come back")
	}
	r.renew(t)
	time.Sleep(50 * time.Millisecond)
	if len(r.sam.calls(startPath)) != 0 || u.started() != 0 {
		t.Fatal("it began while a chat came back")
	}
	if _, ok := r.slots.beginRestart(); ok {
		t.Error("another chat came back, so the update might never begin")
	}
	ended()
	eventually(t, "it starts", func() bool { return u.started() == 1 })
	u.end()
	r.told(t)
}

func TestAChatCanBeDeletedDuringAnUpdate(t *testing.T) {
	r := newRig(t, &stubLauncher{})
	r.create(t, "OPEN")
	eventually(t, "a chat is open", func() bool { slot := r.slots.get("OPEN"); return slot != nil && slot.HandedOver })
	eventually(t, "nothing is starting", func() bool { return r.slots.startingCount() == 0 })
	release, ok := r.slots.holdStarts()
	if !ok {
		t.Fatal("it does not hold")
	}
	defer release()
	if err := r.slots.change("OPEN", func(s *Slot) { s.Deleting = true }); err != nil {
		t.Fatal(err)
	}
	r.slots.settle(t.Context())
	if r.slots.get("OPEN") != nil {
		t.Error("it is still there")
	}
}

// A power cut can come between SAM's yes and the update.
func TestAnUpdateThatNeverBeganIsReportedAfterARestart(t *testing.T) {
	r, u := newRig(t, &stubLauncher{}), &unit{}
	u.on(r.slots, ubuntuHost())
	var during updateRecord
	r.sam.onCall = func(path string) {
		if path == startPath {
			_ = readJSON(r.layout.updateRecord(), &during)
		}
	}
	r.offer("docker")
	r.renew(t)
	eventually(t, "it starts", func() bool { return u.started() == 1 })
	if during.ID != "UPDATE1" || during.Result == nil || during.Result.Problem != problemInterrupted {
		t.Fatalf("when SAM said yes, the machine had noted %+v", during)
	}
	u.end()
	r.told(t)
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
	eventually(t, "it starts", func() bool { return u.started() == 1 })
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

// Nobody can start a chat for ever because of a package manager that hangs.
func TestChatsStartAgainAfterHalfAnHour(t *testing.T) {
	r, u := newRig(t, &stubLauncher{}), &unit{}
	u.on(r.slots, ubuntuHost())
	u.active = true
	for _, began := range []time.Duration{toolUpdateHoldsChats - time.Minute, toolUpdateHoldsChats + time.Second} {
		record := updateRecord{requestedUpdate: requestedUpdate{ID: "UPDATE1", Tool: "docker"}, StartedAt: time.Now().Add(-began)}
		if err := writeJSONFile(r.layout.updateRecord(), record); err != nil {
			t.Fatal(err)
		}
		ctx, stop := context.WithCancel(t.Context())
		r.slots.resumeToolUpdate(ctx)
		if began < toolUpdateHoldsChats {
			time.Sleep(50 * time.Millisecond)
			if r.slots.startsHeld() == nil {
				t.Error("chats start before that")
			}
			stop()
		}
		eventually(t, "chats may start", func() bool { return r.slots.startsHeld() == nil })
		stop()
	}
	if len(r.sam.calls(finishPath)) != 0 || !exists(r.layout.updateRecord()) {
		t.Error("the update counts as over")
	}
}

func TestAResultReachesASAMThatWasAway(t *testing.T) {
	for _, away := range []int{
		http.StatusServiceUnavailable,
		http.StatusNotFound, // an older SAM, which does not know this address
	} {
		t.Run(http.StatusText(away), func(t *testing.T) { resultReachesSAM(t, away) })
	}
}

func resultReachesSAM(t *testing.T, away int) {
	r, u, host := newRig(t, &stubLauncher{}), &unit{fail: errors.New("no systemd")}, ubuntuHost()
	u.on(r.slots, host)
	// A result of last time is not the one of this update.
	if err := writeJSONFile(r.layout.updateResult(), toolResult{Status: toolUpdated}); err != nil {
		t.Fatal(err)
	}
	r.sam.setStatus(finishPath, away)
	r.offer("docker")
	r.renew(t)
	eventually(t, "SAM hears it", func() bool { return len(r.sam.calls(finishPath)) == 1 })
	if r.slots.startsHeld() != nil || !exists(r.layout.updateRecord()) {
		t.Error("chats wait for SAM, or the result is given up")
	}
	// Meanwhile the owner updates Docker themselves, and SAM hears of it.
	host.mu.Lock()
	host.docker = "29.99.0"
	host.mu.Unlock()
	r.slots.tools.forgetReport()
	r.renew(t) // SAM may still offer it
	r.sam.setStatus(finishPath, 0)
	if result := r.told(t); result.Status != toolFailed || result.Problem != problemInterrupted {
		t.Errorf("%+v", result)
	}
	if n := len(r.sam.calls(startPath)); n != 1 {
		t.Errorf("it was taken %d times", n)
	}
	calls := r.sam.calls(finishPath)
	if last := calls[len(calls)-1].body; !strings.Contains(last, `"version":"29.99.0"`) {
		t.Errorf("SAM gets the version of before again: %s", last)
	}
}

func TestAnUpdateThatWasCutOffDoesNotShowTheResultBefore(t *testing.T) {
	r, u := newRig(t, &stubLauncher{}), &unit{}
	u.on(r.slots, ubuntuHost())
	if err := writeJSONFile(r.layout.updateResult(), toolResult{Status: toolUpdated}); err != nil {
		t.Fatal(err)
	}
	r.offer("docker")
	r.renew(t)
	eventually(t, "it starts", func() bool { return u.started() == 1 })
	u.end()
	if result := r.told(t); result.Problem != problemInterrupted {
		t.Errorf("%+v", result)
	}
}

// Only systemd's word that the unit has ended counts. It may be busy, or slow to answer.
func TestAnUpdateRunsUntilSystemdSaysItEnded(t *testing.T) {
	bin := t.TempDir()
	t.Setenv("PATH", bin)
	for answer, runs := range map[string]bool{
		"echo inactive": false, "echo failed": false,
		"echo active": true, "echo activating": true, "echo deactivating": true, "echo no bus >&2; exit 1": true,
	} {
		if err := os.WriteFile(filepath.Join(bin, "systemctl"), []byte("#!/bin/sh\n"+answer+"\n"), 0o755); err != nil {
			t.Fatal(err)
		}
		if toolUpdateRuns(t.Context()) != runs {
			t.Errorf("%q: runs = %v", answer, !runs)
		}
	}
}

func TestAShutdownStopsWhatMayBeStopped(t *testing.T) {
	for step, want := range map[string]string{
		"update": problemInterrupted, "--simulate": problemInterrupted, "--download-only": problemInterrupted,
		"--no-download": "", // it goes on to the end
	} {
		layout, host := Layout{Root: t.TempDir()}, ubuntuHost()
		if err := layout.create(); err != nil {
			t.Fatal(err)
		}
		ctx, shutdown := context.WithCancel(t.Context())
		host.during = func(running string) {
			if running == step {
				shutdown()
			}
		}
		if err := updateTool(ctx, layout, host.tools(), "docker"); err != nil {
			t.Fatal(err)
		}
		var result toolResult
		if err := readJSON(layout.updateResult(), &result); err != nil || result.Problem != want {
			t.Errorf("during %s: %+v %v", step, result, err)
		}
		if installed := len(host.changed()) == 1; installed != (want == "") {
			t.Errorf("during %s: installed = %v", step, installed)
		}
		shutdown()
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
