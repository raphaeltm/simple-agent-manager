package machine

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"testing"
	"time"
)

// TestMacMachine is the prototype's proof on a real Mac: the shipped installer, the real launchd
// service and a real slot, with only SAM itself faked. It needs root and changes the machine, so it
// runs only when asked to:
//
//	SAM_MAC_PROOF=<variant> SAM_MAC_AGENT=<agent binary> SAM_MAC_OUT=<dir>
//
// The variant says how the iOS part runs: slot (as shipped), nosandbox, asuser, or none.
func TestMacMachine(t *testing.T) {
	variant, agent, out := os.Getenv("SAM_MAC_PROOF"), os.Getenv("SAM_MAC_AGENT"), os.Getenv("SAM_MAC_OUT")
	if variant == "" {
		t.Skip("changes this machine; set SAM_MAC_PROOF")
	}
	layout := Layout{Root: DefaultRoot}
	sam := newFakeSAM(t)
	enrolled := Identity{NodeID: "NODE1", UserID: "user1", Name: "test Mac", RuntimeIncarnationID: "inc1",
		CallbackToken: testNodeToken, MachineKey: "key", ControlPlaneURL: sam.URL,
		Tunnel: Tunnel{Hostname: "none", Port: 8444, ConnectorToken: "none"}}
	sam.answers = map[string]any{"/api/runners/enroll": enrolled, "/api/runners/NODE1/token": map[string]string{"callbackToken": testNodeToken}}

	measured := map[string]any{"variant": variant}
	defer func() {
		raw, _ := json.MarshalIndent(measured, "", "  ")
		_ = os.WriteFile(filepath.Join(out, "measured.json"), raw, 0o644)
		t.Logf("%s", raw)
	}()
	seconds := func(since time.Time) float64 { return float64(time.Since(since).Milliseconds()) / 1000 }

	started := time.Now()
	install := exec.Command(agent, "machine", "install", "--url", sam.URL)
	install.Env = append(os.Environ(), "SAM_JOIN_CODE=code")
	text, err := install.CombinedOutput()
	t.Logf("install:\n%s", text)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		// Everything needed to explain a failure, because nobody can log in to this Mac.
		state, _ := exec.Command("/bin/bash", "-c", `cd "$0" && tail -n 60 state/machine.log state/slots/*.log; ls -laR slots | head -60
			for i in 0 1; do id _samws$i; dscl . -read /Users/_samws$i UniqueID NFSHomeDirectory; ps -U _samws$i -o pid,args; done
			/usr/bin/sudo -u _samws0 /usr/bin/sandbox-exec -p '(version 1)(allow default)' "$0/bin/vm-agent" --version; true`, layout.Root).CombinedOutput()
		_ = os.WriteFile(filepath.Join(out, "machine.log"), state, 0o644)
		text, err := exec.Command(layout.Binary(), "machine", "uninstall").CombinedOutput()
		_, left := os.Stat(layout.Root)
		t.Logf("uninstall: %s err=%v, files left: %v", text, err, left == nil)
	})
	within(t, 90*time.Second, "the service reports the Mac online", func() bool { return len(sam.calls("/api/nodes/NODE1/heartbeat")) > 0 })
	measured["installToOnlineSeconds"] = seconds(started)

	within(t, 3*time.Minute, "Apple's tool lookup is cached", func() bool {
		_, err := os.Stat(layout.xcrunCache())
		return err == nil
	})
	measured["toolLookupSeconds"] = seconds(started)

	request := func(method, path, workspace string, body any) int {
		raw, _ := json.Marshal(body)
		req, _ := http.NewRequest(method, "http://127.0.0.1:8444"+path, bytes.NewReader(raw))
		req.Header.Set("Authorization", "Bearer "+sam.management(t, "NODE1", workspace, "user1"))
		for name, value := range route(workspace) {
			req.Header.Set(name, value)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		return resp.StatusCode
	}
	for i, workspace := range []string{"WS1", "WS2"} {
		started = time.Now()
		if got := request("POST", "/workspaces", workspace, map[string]any{"workspaceId": workspace, "projectId": "P", "callbackToken": "cb", "lightweight": false}); got != http.StatusAccepted {
			t.Fatalf("create %s: %d", workspace, got)
		}
		within(t, 90*time.Second, workspace+" is ready", func() bool { return len(sam.calls("/api/workspaces/"+workspace+"/ready")) > 0 })
		measured["workspaceReadySeconds"+strconv.Itoa(i+1)] = seconds(started)
	}

	launcher := sandboxLauncher{layout}
	slots := newSlotManager(layout, &enrolled, launcher)
	slot := &Slot{WorkspaceID: "WS1", ProjectID: "P", Index: 0, Secret: "not-the-real-one"}
	spec := launchSpec{WorkspaceID: "WS1", Index: 0, Dir: layout.SlotDir("WS1"), Env: append(slots.environment(slot), "OTHER_SLOT="+layout.SlotDir("WS2"))}
	run := func(name, script string, how string) error {
		file := filepath.Join(spec.Dir, "work", name)
		body, err := os.ReadFile(filepath.Join(os.Getenv("SAM_MAC_SCRIPTS"), script))
		if err != nil {
			return err
		}
		if err := os.WriteFile(file, body, 0o755); err != nil {
			return err
		}
		cmd, err := launcher.confined(spec, "/bin/bash", file)
		if err != nil {
			return err
		}
		uid := strconv.Itoa(int(cmd.SysProcAttr.Credential.Uid))
		switch how {
		case "nosandbox":
			cmd.Path, cmd.Args = "/bin/bash", []string{"bash", file}
		case "asuser": // the same sandbox and user, but in that user's own launchd domain
			args := append([]string{"asuser", uid, "/usr/bin/sudo", "-u", slotUser(0), "/usr/bin/env", "-i"}, spec.Env...)
			cmd = exec.Command("/bin/launchctl", append(append(args, cmd.Path), cmd.Args[1:]...)...)
			cmd.Dir = spec.Dir
		}
		log, err := os.Create(filepath.Join(out, name+".log"))
		if err != nil {
			return err
		}
		defer log.Close()
		cmd.Stdout, cmd.Stderr = log, log
		return cmd.Run()
	}
	if err := run("isolation", "isolation.sh", "slot"); err != nil {
		t.Errorf("isolation: %v", err)
	}
	if variant != "none" {
		started = time.Now()
		if err := run("ios", "ios.sh", variant); err != nil {
			t.Errorf("ios: %v", err)
		}
		measured["iosSeconds"] = seconds(started)
		_ = command(context.Background(), "/bin/bash", "-c", fmt.Sprintf("cp -R %s/work/out/. %s/ && chmod -R a+rX %s", spec.Dir, out, out))
	}

	// An update restarts the service; the workspaces must not notice.
	before, _ := exec.Command("/usr/bin/pgrep", "-U", strconv.Itoa(firstSlotUID+1)).Output()
	beats := len(sam.calls("/api/nodes/NODE1/ready"))
	_ = command(context.Background(), "/bin/launchctl", "kickstart", "-k", "system/"+serviceName)
	within(t, 90*time.Second, "the service is back", func() bool { return len(sam.calls("/api/nodes/NODE1/ready")) > beats })
	after, _ := exec.Command("/usr/bin/pgrep", "-U", strconv.Itoa(firstSlotUID+1)).Output()
	measured["slotSurvivesServiceRestart"] = len(before) > 0 && bytes.Equal(before, after)

	started = time.Now()
	for _, workspace := range []string{"WS1", "WS2"} {
		if got := request("DELETE", "/workspaces/"+workspace, workspace, deletion(workspace)); got != http.StatusOK {
			t.Errorf("delete %s: %d", workspace, got)
		}
		if _, err := os.Stat(layout.SlotDir(workspace)); !os.IsNotExist(err) {
			t.Errorf("files of %s are still there", workspace)
		}
	}
	measured["deleteBothSeconds"] = seconds(started)
}
