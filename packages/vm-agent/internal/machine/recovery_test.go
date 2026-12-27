package machine

import (
	"context"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/sysinfo"
)

func (r *rig) remove(t *testing.T, workspace string) int {
	return call(r.http, "DELETE", "/workspaces/"+workspace, r.sam.management(t, "NODE1", workspace, "user1"),
		route(workspace), deletion(workspace)).Code
}

// Docker fails while a workspace is deleted, and then the machine restarts.
func TestADeletionThatFailedIsFinishedAfterARestart(t *testing.T) {
	r := newRig(t, &stubLauncher{removeFails: 1})
	r.create(t, "WS1")
	eventually(t, "the workspace runs", func() bool { slot := r.slots.get("WS1"); return slot != nil && slot.HandedOver })
	if status := r.remove(t, "WS1"); status != http.StatusServiceUnavailable {
		t.Fatalf("SAM was told %d for a workspace that is still there", status)
	}
	next := newSlotManager(r.layout, r.slots.cp, r.launcher)
	if err := next.adopt(); err != nil {
		t.Fatal(err)
	}
	next.settle(context.Background())
	if address, _ := r.launcher.Address(context.Background(), "WS1"); next.get("WS1") != nil || address != "" || r.launcher.started() != 1 {
		t.Errorf("a deleted workspace came back: %+v", next.get("WS1"))
	}
}

// Docker may finish creating a container after its start was called off.
func TestDeletingWaitsForTheStartItEnds(t *testing.T) {
	r := newRig(t, &stubLauncher{late: true})
	r.create(t, "WS1")
	eventually(t, "the start is under way", func() bool { return r.launcher.started() == 1 })
	if status := r.remove(t, "WS1"); status != http.StatusOK {
		t.Fatalf("delete: %d", status)
	}
	eventually(t, "nothing is starting", func() bool { return r.slots.startingCount() == 0 })
	if address, _ := r.launcher.Address(context.Background(), "WS1"); address != "" {
		t.Error("its container is still there")
	}
}

func TestRenewingUpdatesTheMachineWhenNothingIsStarting(t *testing.T) {
	r := newRig(t, &stubLauncher{})
	ctx := context.Background()
	const token = "/api/machines/NODE1/token"
	if err := os.WriteFile(r.layout.Binary(), []byte("old"), 0o755); err != nil {
		t.Fatal(err)
	}
	good := "#!/bin/sh\necho new\n"
	r.sam.files = map[string]string{"/api/agent/download": good}
	r.sam.answers = map[string]any{token: map[string]string{"callbackToken": "fresh", "agentRelease": "new"}}
	check := func(what string, want error, binary string) {
		t.Helper()
		err := renewAndUpdate(ctx, r.layout, r.slots.cp, r.slots)
		if raw, _ := os.ReadFile(r.layout.Binary()); !errors.Is(err, want) || string(raw) != binary {
			t.Errorf("%s: %v, agent is %q", what, err, raw)
		}
	}
	_, done := r.slots.beginStart(ctx, "WS1")
	check("while a workspace starts", nil, "old")
	if r.slots.cp.token() != "fresh" {
		t.Error("the new token was not taken")
	}
	done()
	check("with nothing starting", errUpdated, good)

	for _, status := range []int{http.StatusUnauthorized, http.StatusGone} {
		r.sam.setStatus(token, status)
		check("removed from SAM", errRemoved, good)
	}
	r.sam.setStatus(token, http.StatusBadGateway)
	if err := renewAndUpdate(ctx, r.layout, r.slots.cp, r.slots); err == nil || errors.Is(err, errRemoved) {
		t.Errorf("an outage was taken for a removal: %v", err)
	}
}

// The service must end for its new version, and must not end because SAM forgot the machine.
func TestTheServiceEndsOnlyForAnUpdate(t *testing.T) {
	r := newRig(t, &stubLauncher{})
	const token = "/api/machines/NODE1/token"
	r.sam.setStatus(token, http.StatusUnauthorized)
	ctx, cancel := context.WithCancel(context.Background())
	ended := make(chan error, 1)
	go func() { ended <- stayRegistered(ctx, r.layout, r.slots.cp, r.slots) }()
	eventually(t, "it asks", func() bool { return len(r.sam.calls(token)) == 1 })
	cancel()
	if err := <-ended; err != nil || len(r.sam.calls("/api/nodes/")) != 0 {
		t.Errorf("a removed machine: %v, %+v", err, r.sam.calls("/api/nodes/"))
	}

	r.sam.setStatus(token, 0)
	r.sam.files = map[string]string{"/api/agent/download": "#!/bin/sh\necho new\n"}
	r.sam.answers = map[string]any{token: map[string]string{"callbackToken": "fresh", "agentRelease": "new"}}
	if err := stayRegistered(context.Background(), r.layout, r.slots.cp, r.slots); !errors.Is(err, errUpdated) {
		t.Errorf("an update: %v", err)
	}
	r.sam.answers[token] = map[string]string{"callbackToken": "fresh", "agentRelease": sysinfo.Version}
	ctx, cancel = context.WithCancel(context.Background())
	go func() { ended <- stayRegistered(ctx, r.layout, r.slots.cp, r.slots) }()
	eventually(t, "it reports", func() bool { return len(r.sam.calls("/api/nodes/NODE1/heartbeat")) == 1 })
	if body := r.sam.calls("/api/nodes/NODE1/heartbeat")[0].body; !strings.Contains(body, `"keptBytes":0,"keptChats":0`) {
		t.Errorf("its page cannot say how many chats sleep on it: %s", body)
	}
	cancel()
	if err := <-ended; err != nil || len(r.sam.calls("/api/nodes/NODE1/ready")) != 1 {
		t.Errorf("an ordinary machine: %v", err)
	}
}

// SAM may continue the chats of a removed machine elsewhere, so they must not go on here too.
func TestARemovedMachineStopsItsWorkspacesAndKeepsTheirFiles(t *testing.T) {
	r := newRig(t, &stubLauncher{})
	background := context.Background()
	slot, _, err := r.slots.allocate(createRequest{WorkspaceID: "WS1"})
	if err != nil || r.slots.start(background, slot) != nil || r.slots.change("WS1", handedOver) != nil {
		t.Fatal("could not start", err)
	}
	work := filepath.Join(r.layout.SlotDir("WS1"), "unpushed")
	if err := os.WriteFile(work, []byte("work"), 0o600); err != nil {
		t.Fatal(err)
	}
	const token = "/api/machines/NODE1/token"
	r.sam.answers = map[string]any{token: map[string]string{"callbackToken": "fresh", "agentRelease": sysinfo.Version}}
	// hears runs the service until SAM answered with status, then looks after the workspaces once.
	hears := func(status int) (running bool) {
		t.Helper()
		r.sam.setStatus(token, status)
		asked := len(r.sam.calls(token))
		ctx, cancel := context.WithCancel(background)
		ended := make(chan error, 1)
		go func() { ended <- stayRegistered(ctx, r.layout, r.slots.cp, r.slots) }()
		eventually(t, "it asks", func() bool { return len(r.sam.calls(token)) > asked })
		time.Sleep(200 * time.Millisecond) // the answer has to arrive
		cancel()
		<-ended
		r.slots.settle(background)
		address, _ := r.launcher.Address(background, "WS1")
		if address != r.slots.address("WS1") {
			t.Errorf("after %d it runs at %q, and calls go to %q", status, address, r.slots.address("WS1"))
		}
		return address != ""
	}
	if !hears(http.StatusBadGateway) {
		t.Error("an outage stopped the workspace")
	}
	if hears(http.StatusUnauthorized) {
		t.Error("the workspace runs on after the machine was removed")
	}
	if hears(http.StatusBadGateway) {
		t.Error("an outage started it again")
	}
	// The machine starts again and cannot reach SAM yet.
	next := newSlotManager(r.layout, r.slots.cp, r.launcher)
	if err := next.adopt(); err != nil {
		t.Fatal(err)
	}
	next.settle(background)
	if address, _ := r.launcher.Address(background, "WS1"); address != "" {
		t.Error("a reboot started it again")
	}
	if raw, _ := os.ReadFile(work); string(raw) != "work" {
		t.Error("its files are gone")
	}
	if !hears(0) {
		t.Error("it did not start again once SAM knew the machine")
	}
	if there(r.layout.Removed()) {
		t.Error("the machine still counts as removed")
	}
}

// A machine that was removed while it was off does not know that yet when it starts.
func TestAfterAStartSAMSpeaksBeforeWorkspacesRun(t *testing.T) {
	r := newRig(t, &stubLauncher{})
	if _, _, err := r.slots.allocate(createRequest{WorkspaceID: "WS1"}); err != nil || r.slots.change("WS1", handedOver) != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go r.slots.keep(ctx)
	time.Sleep(300 * time.Millisecond)
	if n := r.launcher.started(); n != 0 {
		t.Fatalf("%d workspaces started before SAM answered", n)
	}
	r.slots.heard(false)
	eventually(t, "it starts", func() bool { return r.launcher.started() == 1 })
}

func TestJoiningAgainAfterALostAnswerIsTheSameMachine(t *testing.T) {
	r := newRig(t, &stubLauncher{})
	const path = "/api/machines/enroll"
	answer := map[string]any{"nodeId": "NODE1", "name": "Box", "machineKey": "key"}
	r.sam.answers = map[string]any{path: answer}
	join := func() error { _, err := enroll(context.Background(), r.layout, r.sam.URL, "code"); return err }
	if err := join(); err == nil {
		t.Error("accepted a tunnel connector that cannot be checked")
	}
	if _, err := r.layout.loadIdentity(); err == nil {
		t.Error("a refused answer was saved")
	}
	answer["cloudflared"] = map[string]string{"sha256": "abc"}
	if err := join(); err != nil {
		t.Fatal(err)
	}
	if id, err := r.layout.loadIdentity(); err != nil || id.NodeID != "NODE1" || id.ControlPlaneURL != r.sam.URL {
		t.Errorf("saved %+v, %v", id, err)
	}
	installID, _ := os.ReadFile(filepath.Join(r.layout.State(), "install-id"))
	for _, c := range r.sam.calls(path) {
		if len(installID) != 36 || !strings.Contains(c.body, `"installId":"`+string(installID)+`"`) {
			t.Errorf("asked with %s", c.body)
		}
	}
}

func TestUninstallKeepsEverythingWhileWorkspacesRemain(t *testing.T) {
	file := filepath.Join(t.TempDir(), "state")
	if err := os.WriteFile(file, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	if err := deleteAll(ctx, func(context.Context) error { return errors.New("docker is down") }, file); err == nil {
		t.Error("reported as removed")
	}
	if _, err := os.Stat(file); err != nil {
		t.Fatal("the machine's record of its workspaces is gone")
	}
	if err := deleteAll(ctx, func(context.Context) error { return nil }, file); err != nil {
		t.Error(err)
	}
	if _, err := os.Stat(file); !os.IsNotExist(err) {
		t.Error("files stayed")
	}
}
