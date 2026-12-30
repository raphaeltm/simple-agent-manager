package machine

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"
)

func testSpec(layout Layout) launchSpec {
	return launchSpec{WorkspaceID: "01WS", Binary: layout.Binary(), EnvFile: layout.SlotEnv("01WS"), Dir: layout.SlotDir("01WS")}
}

func TestSlotHasOwnNetwork(t *testing.T) {
	t.Setenv(ownNetworkEnv, "")
	if SlotHasOwnNetwork() {
		t.Fatal("a workspace that shares the host's network must not collect machine totals")
	}
	config, err := (containerLauncher{}).Prepare(t.Context(), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range config.Env {
		if name, value, ok := strings.Cut(entry, "="); ok && name == ownNetworkEnv {
			t.Setenv(name, value)
		}
	}
	if SlotHasOwnNetwork() != (runtime.GOOS == "linux") {
		t.Errorf("unexpected network ownership on %s", runtime.GOOS)
	}
}

func values(args []string, flag string) (out []string) {
	for i, arg := range args[:len(args)-1] {
		if arg == flag {
			out = append(out, args[i+1])
		}
	}
	return out
}

func assertContainerIsolation(t *testing.T, layout Layout, name string, args []string) {
	t.Helper()
	line := strings.Join(args, " ")
	for _, forbidden := range []string{"--privileged", "docker.sock:", "/var/run", "--network host", "--pid=", "--pid host", "0.0.0.0", layout.State() + ":"} {
		if strings.Contains(line, forbidden) {
			t.Errorf("%s has %q: %s", name, forbidden, line)
		}
	}
	for _, mount := range values(args, "--volume") {
		source, options, _ := strings.Cut(mount, ":")
		// The slot could replace anything inside its directory with a link to elsewhere.
		if strings.HasPrefix(source, layout.SlotDir("01WS")+"/") {
			t.Errorf("%s mounts %s, which the workspace controls", name, source)
		}
		if source != layout.SlotDir("01WS") && !strings.HasSuffix(options, ":ro") {
			t.Errorf("%s can write to %s", name, source)
		}
	}
}

func TestContainersGetNoHoldOnTheMachine(t *testing.T) {
	layout := Layout{Root: "/opt/sam"}
	c := containerLauncher{layout: layout, innerProfile: appArmorProfile}
	slot, inner := c.slotArgs(testSpec(layout)), c.innerArgs(testSpec(layout))
	assertContainerIsolation(t, layout, "workspace", slot)
	assertContainerIsolation(t, layout, "inner docker", inner)
	// Agents remember absolute paths, so a chat must find its files where they were before it slept.
	if mounts := values(slot, "--volume"); !slices.Contains(mounts, layout.SlotDir("01WS")+":/workspaces") {
		t.Errorf("the workspace's files are elsewhere: %v", mounts)
	}
	if publish := values(slot, "--publish"); !slices.Equal(publish, []string{"127.0.0.1::18102"}) {
		t.Errorf("published: %v", publish)
	}
	if user := values(slot, "--user"); !slices.Equal(user, []string{"1000:1000"}) {
		t.Errorf("the workspace runs as %v", user)
	}
	// Its agent runs nothing before the block on the cloud's metadata address is in place.
	at, err := c.Prepare(t.Context(), t.TempDir())
	if err != nil || !slices.Contains(at.Env, "SAM_SLOT_OWN_NETWORK=true") {
		t.Errorf("the workspace does not wait for its metadata block: %v %v", at.Env, err)
	}
	// Root in the workspace, together with the looser second container, could take over the machine.
	if options := values(slot, "--security-opt"); !slices.Equal(options, []string{"no-new-privileges"}) {
		t.Errorf("the workspace's confinement: %v", options)
	}
	for name, want := range map[string]struct{ args, added []string }{
		"workspace": {slot, nil}, "inner docker": {inner, []string{"SETUID", "SETGID"}},
		"agent install": {layout.warmArgs("https://api.example.test"), nil},
	} {
		if drop, add := values(want.args, "--cap-drop"), values(want.args, "--cap-add"); !slices.Equal(drop, []string{"ALL"}) || !slices.Equal(add, want.added) {
			t.Errorf("%s: drops %v, adds %v", name, drop, add)
		}
		if len(values(want.args, "--pids-limit")) != 1 {
			t.Errorf("%s may start processes without end", name)
		}
	}
	// Docker's --init would hold the slot's environment, readable by the workspace's own user.
	if slices.Contains(slot, "--init") {
		t.Errorf("the workspace starts under Docker's init: %v", slot)
	}
	if tail := slot[len(slot)-2:]; !slices.Equal(tail, []string{slotImage, SlotInitCommand}) {
		t.Errorf("the workspace's process 1 is not the agent's slot init: %v", tail)
	}
	if restart := values(slot, "--restart"); !slices.Equal(restart, []string{"no"}) {
		t.Errorf("Docker restarts the workspace (%v), and then without its metadata block", restart)
	}
}

func TestOnlyDockersOwnAnswerMeansMissing(t *testing.T) {
	ctx := context.Background()
	for text, want := range map[string]bool{
		"Error response from daemon: No such container: sam-ws-1":        true,
		"Error response from daemon: get sam-ws-1: no such volume":       true,
		"Error response from daemon: network sam-ws-1 not found":         true,
		"Cannot connect to the Docker daemon. No such file or directory": false,
		"docker: command not found":                                      false,
	} {
		if err := command(ctx, "sh", "-c", `echo "$0" >&2; exit 1`, text); isMissing(err) != want {
			t.Errorf("%q: missing=%v", text, !want)
		}
	}
	if err := command(ctx, "/nonexistent/docker"); err == nil || isMissing(err) {
		t.Errorf("without Docker everything counts as removed: %v", err)
	}
}

func TestAWorkspaceWaitsForItsMetadataBlock(t *testing.T) {
	routes := filepath.Join(t.TempDir(), "route")
	const head = "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\n" +
		"eth0\t00000000\t010012AC\t0003\t0\t0\t0\t00000000\t0\t0\t0\n"
	write := func(content string) {
		if err := os.WriteFile(routes, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	// A route to that network is the opposite of a block.
	for name, line := range map[string]string{"no route": "", "a real route": "eth0\t0000FEA9\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0\n"} {
		write(head + line)
		if awaitMetadataBlock(routes, 10*time.Millisecond) == nil {
			t.Errorf("started with %s", name)
		}
	}
	time.AfterFunc(100*time.Millisecond, func() { write(head + "*\t0000FEA9\t00000000\t0201\t0\t0\t0\t0000FFFF\t0\t0\t0\n") })
	if err := awaitMetadataBlock(routes, 10*time.Second); err != nil {
		t.Error(err)
	}
}
