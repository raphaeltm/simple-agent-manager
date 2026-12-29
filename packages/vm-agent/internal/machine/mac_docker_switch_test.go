package machine

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"os"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// aMac answers as a Mac without news from Apple.
func aMac(t *testing.T) (*rig, *unit) {
	r, u := newMacRig(t), &unit{}
	u.on(r.slots, ubuntuHost())
	r.slots.tools.host = hostTools{system: "darwin", run: func(context.Context, string, ...string) (string, error) {
		return "", errors.New("exit status 1")
	}}
	return r, u
}

// reported is what the machine says about Docker with its next token request.
func (r *rig) reported(t *testing.T, path string) (docker toolReport, all []string) {
	t.Helper()
	calls := r.sam.calls(path)
	var said struct{ Tools []toolReport }
	if err := json.Unmarshal([]byte(calls[len(calls)-1].body), &said); err != nil {
		t.Fatal(err)
	}
	for _, tool := range said.Tools {
		all = append(all, tool.ID)
		if tool.ID == "docker" {
			docker = tool
		}
	}
	return docker, all
}

func TestAMacSaysAtOnceWhetherDockerIsOn(t *testing.T) {
	r, _ := aMac(t)
	r.renew(t)
	// CanUpdate would have an earlier SAM offer an update that a Mac does not have.
	off, all := r.reported(t, tokenPath)
	if off.Switch != "off" || off.CanUpdate || !slices.Equal(all, []string{"docker", "macos", "xcode"}) {
		t.Errorf("without Docker it reports %+v of %v", off, all)
	}
	if err := writeJSONFile((macDocker{r.layout}).settingsFile(), dockerSettings{4, 4, 60}); err != nil {
		t.Fatal(err)
	}
	r.renew(t)
	if on, _ := r.reported(t, tokenPath); on.Switch != "on" {
		t.Errorf("the owner switched it on in the Terminal, and the machine reports %+v", on)
	}
}

func TestOnlyAMacHasASwitchForDocker(t *testing.T) {
	if got := slices.Sorted(maps.Keys(toolUpdaters["darwin"])); !slices.Equal(got, []string{"docker-off", "docker-on"}) {
		t.Errorf("SAM can ask a Mac for %v", got)
	}
	for _, action := range []string{dockerOnAction, dockerOffAction} {
		r, u := newRig(t, &stubLauncher{}), &unit{}
		u.on(r.slots, ubuntuHost())
		r.offer(action)
		r.renew(t)
		if result := r.told(t); result.Problem != problemUnknownTool || u.started() != 0 {
			t.Errorf("Linux took %s: %+v", action, result)
		}
	}
	for _, action := range []string{"docker", "docker-on --memory 64", "xcode"} {
		r, u := aMac(t)
		r.offer(action)
		r.renew(t)
		if result := r.told(t); result.Problem != problemUnknownTool || u.started() != 0 {
			t.Errorf("a Mac took %q: %+v", action, result)
		}
	}
}

// Switching Docker on may take many minutes, and a chat on a Mac starts without it.
func TestChatsOnAMacDoNotWaitForTheSwitch(t *testing.T) {
	r, u := aMac(t)
	r.offer(dockerOnAction)
	r.renew(t)
	eventually(t, "it starts", func() bool { return u.started() == 1 })
	eventually(t, "chats may start", func() bool { return r.slots.startsHeld() == nil })
	r.create(t, "NEW")
	r.runs(t, "NEW")
	r.renew(t) // SAM may still name it
	if u.started() != 1 || len(r.sam.calls(startPath)) != 1 || len(r.sam.calls(finishPath)) != 0 {
		t.Fatalf("started %d times, and SAM was told of %d ends", u.started(), len(r.sam.calls(finishPath)))
	}
	// Docker is on now, and SAM hears both together.
	if err := errors.Join(writeJSONFile((macDocker{r.layout}).settingsFile(), dockerSettings{4, 4, 60}),
		writeJSONFile(r.layout.updateResult(), toolResult{Status: toolUpdated})); err != nil {
		t.Fatal(err)
	}
	u.end()
	if result := r.told(t); result.Status != toolUpdated {
		t.Errorf("SAM was told %+v", result)
	}
	if docker, _ := r.reported(t, finishPath); docker.Switch != "on" {
		t.Errorf("with the result SAM hears %+v", docker)
	}
}

func TestASignatureForOnDoesNotCountForOff(t *testing.T) {
	mine := newPasskey(t, "mine")
	for name, test := range map[string]struct{ signed, asked, told string }{
		"what was signed":  {signed: dockerOnAction, asked: dockerOnAction},
		"on, asked is off": {signed: dockerOnAction, asked: dockerOffAction, told: problemLocked},
		"off, asked is on": {signed: dockerOffAction, asked: dockerOnAction, told: problemLocked},
		"SAM alone asks":   {asked: dockerOnAction, told: problemLocked},
	} {
		t.Run(name, func(t *testing.T) {
			r, u := aMac(t)
			r.id.ControlPlaneURL = "https://api.sam.test"
			r.slots.cp.http.Transport = throughSAM(r.sam.URL)
			if err := writeJSONFile(r.layout.lock(), machineLock{[]lockPasskey{mine.stored(t)}}); err != nil {
				t.Fatal(err)
			}
			r.renew(t)
			var said struct{ Lock lockReport }
			if err := json.Unmarshal([]byte(r.sam.calls(tokenPath)[0].body), &said); err != nil || said.Lock.State != "on" {
				t.Fatalf("SAM does not hear of the Mac's lock: %+v %v", said, err)
			}
			offer := map[string]any{"id": "UPDATE1", "tool": test.asked}
			if test.signed != "" {
				offer["signature"] = mine.sign(t, goodAssertion(lockChallenge("NODE1", test.signed, said.Lock.Nonce)))
			}
			r.sam.answers = map[string]any{tokenPath: map[string]any{"callbackToken": "fresh", "toolUpdate": offer}}
			r.renew(t)
			if test.told == "" {
				eventually(t, "it starts", func() bool { return u.started() == 1 })
				u.end()
				r.told(t)
				return
			}
			if result := r.told(t); result.Problem != test.told || u.started() != 0 {
				t.Errorf("SAM was told %+v, and it started %d times", result, u.started())
			}
		})
	}
}

func TestASwitchThatIsThereAlreadyChangesNothing(t *testing.T) {
	layout := lockedLayout(t)
	d := macDocker{layout}
	if got := switchMacDockerOff(hostTools{}, t.Context(), layout); got.Status != toolCurrent {
		t.Errorf("off, without Docker: %+v", got)
	}
	chosen := dockerSettings{CPUs: 3, MemoryGB: 12, DiskGB: 200}
	if err := writeJSONFile(d.settingsFile(), chosen); err != nil {
		t.Fatal(err)
	}
	if got := switchMacDockerOn(hostTools{}, t.Context(), layout); got.Status != toolCurrent {
		t.Errorf("on, with Docker: %+v", got)
	}
	var now dockerSettings
	if err := readJSON(d.settingsFile(), &now); err != nil || now != chosen {
		t.Errorf("the owner's sizes are now %+v %v", now, err)
	}
}

func TestDockerThatDoesNotArriveStaysOff(t *testing.T) {
	if runtime.GOOS == "darwin" {
		t.Skip("this would install Docker")
	}
	layout := lockedLayout(t)
	if got := switchMacDockerOn(hostTools{}, t.Context(), layout); got.Status != toolFailed || got.Problem != problemNotDownloaded {
		t.Errorf("%+v", got)
	}
	if (macDocker{layout}).on() {
		t.Error("it counts as on")
	}
}

// The process stands for one that switches Docker on while the service that started it ends.
func TestTheSwitchRunsApartFromTheService(t *testing.T) {
	layout := lockedLayout(t)
	if runsApart(layout) {
		t.Error("something runs before anything was started")
	}
	program := "#!/bin/sh\necho \"$*\" > " + layout.State() + "/called\nps -o sid= -p $$ > " + layout.State() + "/session.new && mv " + layout.State() + "/session.new " + layout.State() + "/session\n" +
		"while [ ! -e " + layout.State() + "/finish ]; do sleep 0.02; done\n"
	if err := os.WriteFile(layout.Binary(), []byte(program), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := startApart(layout, dockerOnAction); err != nil {
		t.Fatal(err)
	}
	// At once, not only when the process got around to say so.
	if !runsApart(layout) {
		t.Error("it was started and looks as if it had ended")
	}
	if err := startApart(layout, dockerOffAction); err == nil {
		t.Error("a second one runs at the same time")
	}
	eventually(t, "it is called", func() bool { return exists(layout.State() + "/session") })
	if called, _ := os.ReadFile(layout.State() + "/called"); strings.TrimSpace(string(called)) != "machine update-tool docker-on" {
		t.Errorf("it is called with %q", called)
	}
	ours, err := unix.Getsid(0)
	if err != nil {
		t.Fatal(err)
	}
	said, _ := os.ReadFile(layout.State() + "/session")
	if theirs, err := strconv.Atoi(strings.TrimSpace(string(said))); err != nil || theirs == ours {
		t.Errorf("the service is in session %d, and it in %q", ours, said)
	}
	time.Sleep(50 * time.Millisecond)
	if !runsApart(layout) {
		t.Error("it still runs")
	}
	if err := os.WriteFile(layout.State()+"/finish", nil, 0o600); err != nil {
		t.Fatal(err)
	}
	eventually(t, "it has ended", func() bool { return !runsApart(layout) })
}

// `docker on` runs in a process of its own, which does not know the numbers that the service gives out.
func TestTheOwnRulesLeaveThoseOfTheChats(t *testing.T) {
	const theirs = "rules of a chat that just started\n"
	pfLoaded.Lock()
	before := pfLoaded.rules[samToolsAnchor()]
	pfLoaded.rules[samToolsAnchor()] = theirs
	delete(pfLoaded.rules, filterAnchor)
	pfLoaded.Unlock()
	if err := loadOwnRules(t.Context()); err != nil {
		t.Fatal(err)
	}
	pfLoaded.Lock()
	defer pfLoaded.Unlock()
	if now := pfLoaded.rules[samToolsAnchor()]; now != theirs {
		t.Errorf("a chat's rules are now %q", now)
	}
	if own := pfLoaded.rules[filterAnchor]; !strings.Contains(own, metadataNetwork) {
		t.Errorf("the metadata network is open to Docker: %q", own)
	}
	pfLoaded.rules[samToolsAnchor()] = before
}
