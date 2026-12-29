//go:build integration && darwin

package machine

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"
)

// TestDockerSwitchOnARealMac installs SAM's service and switches Docker on and off as the machine's page
// does. In the middle of switching on, the service starts again, as after an update of SAM. Without
// AbandonProcessGroup in the service's definition, launchd would end this too. Needs what
// TestServiceOnARealMac needs, except for the second build.
func TestDockerSwitchOnARealMac(t *testing.T) {
	layout, service := Layout{Root: DefaultRoot}, launchdService{}
	if os.Geteuid() != 0 || exists(layout.Root) || exists(service.Path()) {
		t.Fatal("run this as root, on a Mac without SAM")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Minute)
	defer cancel()
	binary := os.Getenv("SAM_AGENT_BINARY")
	version, err := output(ctx, binary, "machine", "version")
	if err != nil {
		t.Fatal(err)
	}
	// Stands in for the tunnel connector, which needs a tunnel.
	connector := "#!/bin/sh\nwhile :; do sleep 1; done\n"
	digest := sha256.Sum256([]byte(connector))
	sam := newFakeSAM(t)
	cloudflared := Connector{Version: "test", URL: sam.URL + "/cloudflared", SHA256: hex.EncodeToString(digest[:])}
	sam.files = map[string]string{"/cloudflared": connector}
	const token = "/api/machines/NODE1/token"
	offer := func(update any) {
		sam.mu.Lock()
		defer sam.mu.Unlock()
		sam.answers = map[string]any{
			"/api/machines/enroll": Identity{NodeID: "NODE1", UserID: "user1", Name: "test Mac", RuntimeIncarnationID: "inc1",
				CallbackToken: testNodeToken, MachineKey: "key", ControlPlaneURL: sam.URL,
				Tunnel: Tunnel{Port: 18190, ConnectorToken: "none"}, Cloudflared: cloudflared},
			token: map[string]any{"callbackToken": testNodeToken, "agentRelease": version, "cloudflared": cloudflared,
				"kept": keptRules{Days: 7, DiskPercent: 99}, "toolUpdate": update},
		}
	}
	offer(nil)
	t.Cleanup(func() {
		if !exists(layout.Binary()) {
			return
		}
		if t.Failed() {
			logs, _ := os.ReadFile(layout.machineLog())
			t.Logf("%s", tail(string(logs), 6000))
		}
		if err := command(context.Background(), layout.Binary(), "machine", "uninstall"); err != nil {
			t.Error(err)
		}
		if names, err := output(context.Background(), "/usr/bin/dscl", ".", "-list", "/Users"); err != nil || strings.Contains(names, accountPrefix) || exists(layout.Root) {
			t.Errorf("uninstalled: something is left (%v)", err)
		}
	})
	install := exec.CommandContext(ctx, binary, "machine", "install", "--url", sam.URL)
	install.Env = append(os.Environ(), "SAM_JOIN_CODE=code")
	if out, err := install.CombinedOutput(); err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
	within(t, time.Minute, "the machine is ready", func() bool { return len(sam.calls("/api/nodes/NODE1/ready")) > 0 })

	restart := func() {
		t.Helper()
		if err := command(ctx, "/bin/launchctl", "kickstart", "-k", "system/"+launchdName); err != nil {
			t.Fatal(err)
		}
	}
	// said is Docker's row in the last report that has one.
	said := func(calls []seen) string {
		for i := len(calls) - 1; i >= 0; i-- {
			var body struct {
				Tools []toolReport `json:"tools"`
			}
			_ = json.Unmarshal([]byte(calls[i].body), &body)
			for _, tool := range body.Tools {
				if tool.ID == "docker" {
					return tool.Switch
				}
			}
		}
		return "nothing"
	}
	d := macDocker{layout}
	restart() // to ask for a token now
	within(t, 2*time.Minute, "SAM hears that Docker is off", func() bool { return said(sam.calls(token)) == "off" })

	ask := func(id, tool string, meanwhile func()) {
		t.Helper()
		path := "/api/machines/NODE1/tool-updates/" + id
		began := time.Now()
		offer(map[string]string{"id": id, "tool": tool})
		restart()
		within(t, 2*time.Minute, tool+" is taken", func() bool { return len(sam.calls(path+"/start")) > 0 })
		offer(nil)
		meanwhile()
		within(t, 15*time.Minute, tool+" ended", func() bool { return len(sam.calls(path+"/finish")) > 0 })
		finish := sam.calls(path + "/finish")
		var result toolResult
		if err := json.Unmarshal([]byte(finish[0].body), &result); err != nil || result.Status != toolUpdated {
			t.Fatalf("%s: %s %v", tool, finish[0].body, err)
		}
		if want := strings.TrimPrefix(tool, "docker-"); said(finish) != want || d.on() != (want == "on") {
			t.Fatalf("%s: SAM heard %q, and Docker is on: %v", tool, said(finish), d.on())
		}
		t.Logf("%s took %s", tool, time.Since(began).Round(time.Second))
	}
	ask("ON1", dockerOnAction, func() {
		within(t, time.Minute, "Docker is being switched on", func() bool { return runsApart(layout) })
		doing := func() string {
			found, _ := output(ctx, "/usr/bin/pgrep", "-f", "machine "+updateToolCommand)
			return found
		}
		before := doing()
		restart()
		pause(ctx, 5*time.Second)
		if now := doing(); before == "" || now != before || !runsApart(layout) {
			t.Fatalf("the restart of the service changed what switches Docker on: %q, then %q", before, now)
		}
	})
	if answer, err := d.ask(ctx, "run", "--rm", "--quiet", "alpine", "echo", "works"); err != nil || answer != "works" {
		t.Errorf("Docker does not work: %q %v", answer, err)
	}
	if runsApart(layout) {
		t.Error("Docker itself keeps the file locked that says that an update runs")
	}
	ask("OFF1", dockerOffAction, func() {})
	if exists(d.root()) || exists(d.service()) {
		t.Error("something of Docker is left")
	}
}
