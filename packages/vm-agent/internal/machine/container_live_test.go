//go:build integration

package machine

import (
	"context"
	"errors"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/opencontainers/selinux/go-selinux"
)

// TestContainersOnRealDocker proves what the arguments only claim. It needs root and Docker, and
// adds an AppArmor profile to the machine it runs on while it runs:
//
//	sudo env PATH="$PATH" go test -tags integration ./internal/machine -run RealDocker -v

type containerProof struct {
	t             *testing.T
	ctx           context.Context
	layout        Layout
	l             launcher
	r             *rig
	brokered      chan string
	outside       string
	sentinel      string
	outsideLabels map[string]string
	// ownDocker proves chats that have a Docker of their own (chat_docker_live_test.go).
	ownDocker bool
}

func TestContainersOnRealDocker(t *testing.T) {
	p := newContainerProof(t)
	p.checkNativeSystemdExecution()
	p.startSlots()
	p.checkNativeSystemdExecution()
	p.checkCgroupConfinement()
	p.checkWorkspaceConfinement()
	p.checkPeerDockerPaths()
	p.checkSharedReadOnlyMount()
	p.checkSELinuxCategories()
	p.checkUsage()
	p.checkIsolation()
	p.checkNestedHostControl()
	p.checkComposeUpPublishedPort()
	p.checkSecretAndBroker()
	p.checkRestart()
	p.checkMachineRemoval()
	p.checkCgroupConfinement()
	// Removal recreates both slots, including the peer's transient dev server. Restore its
	// positive control before checking that sleeping one chat leaves the other working.
	if got, err := p.in("LIVE2", "(node -e 'require(\"http\").createServer((q,s)=>s.end(\"two\")).listen(3000)' >/dev/null 2>&1 &) ; sleep 1; curl -sf http://localhost:3000"); err != nil || got != "two" {
		t.Fatal("the recreated peer dev server did not answer")
	}
	p.checkSleepWake()
	p.checkNativeUpgradeRollback()
}

func requireLiveSELinuxMode(t *testing.T) {
	t.Helper()
	if expected := os.Getenv("SAM_TEST_SELINUX"); expected != "" {
		enabled, err := dockerUsesSELinux(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		switch expected {
		case "enforcing":
			if !enabled || selinux.EnforceMode() != selinux.Enforcing {
				t.Fatal("this proof requires Docker SELinux and an enforcing host")
			}
		case "absent":
			if enabled {
				t.Fatal("this control requires Docker without SELinux")
			}
		default:
			t.Fatal("SAM_TEST_SELINUX must be enforcing or absent")
		}
	}
}

func assertLauncherSELinuxMode(t *testing.T, l launcher) {
	t.Helper()
	if expected := os.Getenv("SAM_TEST_SELINUX"); expected != "" {
		if l.(containerLauncher).selinux != (expected == "enforcing") {
			t.Fatal("launcher did not retain the required Docker SELinux mode")
		}
	}
}

func newContainerProof(t *testing.T) *containerProof { return newContainerProofWith(t, false) }

func newContainerProofWith(t *testing.T, ownDocker bool) *containerProof {
	t.Helper()
	if os.Geteuid() != 0 {
		t.Fatal("run this as root")
	}
	// This integration owns its disposable host; it must never remove a registered machine's chats.
	if _, err := os.Stat((Layout{Root: DefaultRoot}).Identity()); !os.IsNotExist(err) {
		t.Fatal("use an unregistered disposable host for this integration")
	}
	requireLiveSELinuxMode(t)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	t.Cleanup(cancel)
	// Retain the real install parent, including CI's group-writable /opt.
	// Non-SELinux Docker must preserve the existing read-only native mount.
	root, err := os.MkdirTemp("/opt", "sam-test-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(root) })
	layout := Layout{Root: root}
	if err := layout.create(); err != nil {
		t.Fatal(err)
	}
	build := exec.Command("go", "build", "-buildvcs=false", "-o", layout.Binary(), "../..")
	build.Env = append(os.Environ(), "CGO_ENABLED=0")
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	// Go's linker creates mode 0775, which stays group-writable under umask 0002.
	// Match installSelf's mode without changing the host's directory permissions.
	if err := os.Chmod(layout.Binary(), 0o755); err != nil {
		t.Fatal(err)
	}
	labels, err := dockerUsesSELinux(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if labels {
		if err := checkExecutablePath(layout.Binary(), false); err != nil {
			t.Fatalf("native executable fixture is not in a trusted path: %v", err)
		}
		if err := nativeExecutableLabel(ctx, layout.Binary(), layout.Binary()); err != nil {
			t.Fatal(err)
		}
	}
	if err := layout.prepareDocker(ctx); err != nil {
		t.Fatal(err)
	}
	l, err := newContainerLauncher(ctx, layout)
	if err != nil {
		t.Fatal(err)
	}
	assertLauncherSELinuxMode(t, l)
	if ownDocker {
		c := l.(containerLauncher)
		c.ownDocker = true
		if err := writePrivate(layout.chatDockerSetting(), nil); err != nil {
			t.Fatal(err)
		}
		l = c
		reserveLiveChatIDs(t, ctx)
	}
	t.Logf("actual Docker SELinux mode retained by launcher: %t", l.(containerLauncher).selinux)

	r := newRigAt(t, l, layout)
	brokered := liveProofBroker(t, ctx, l, layout, r)
	t.Cleanup(func() {
		cleanup, cancelCleanup := context.WithTimeout(context.Background(), 2*time.Minute)
		defer cancelCleanup()
		if err := l.RemoveAll(cleanup); err != nil {
			t.Error(err)
		}
		assertLiveDockerClean(t, cleanup)
	})

	return &containerProof{t: t, ctx: ctx, layout: layout, l: l, r: r, brokered: brokered, ownDocker: ownDocker}
}

func (p *containerProof) makeSentinel() {
	t, l := p.t, p.l
	outside, err := os.MkdirTemp("/opt", "sam-external-sentinel-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(outside) })
	sentinel := filepath.Join(outside, "unchanged")
	if err := os.WriteFile(sentinel, []byte("outside SAM"), 0o600); err != nil {
		t.Fatal(err)
	}
	outsideLabels := map[string]string{}
	if l.(containerLauncher).selinux {
		for _, target := range []string{outside, sentinel} {
			before, labelErr := selinux.LfileLabel(target)
			if labelErr != nil || before == "" {
				t.Fatalf("external sentinel label: %q %v", before, labelErr)
			}
			outsideLabels[target] = before
		}
	}

	p.outside, p.sentinel, p.outsideLabels = outside, sentinel, outsideLabels
}

func (p *containerProof) startSlots() {
	p.makeSentinel()
	levels := map[string]bool{}
	for _, id := range []string{"LIVE1", "LIVE2"} {
		p.startSlot(id)
		p.checkPair(id, levels)
		if content, err := os.ReadFile(p.sentinel); err != nil || string(content) != "outside SAM" {
			p.t.Fatal("external sentinel changed")
		}
	}
}

func (p *containerProof) startSlot(id string) {
	t, ctx, layout, r := p.t, p.ctx, p.layout, p.r
	slot, _, err := r.slots.allocate(createRequest{WorkspaceID: id, ProjectID: "P"})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(layout.SlotDir(id), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(p.outside, filepath.Join(layout.SlotDir(id), "external-sentinel")); err != nil {
		t.Fatal(err)
	}
	began := time.Now()
	if err := r.slots.start(ctx, slot); err != nil {
		logs, _ := output(ctx, "docker", "logs", slotContainer(id))
		t.Fatalf("%v\n%s", err, logs)
	}
	if err := r.slots.change(id, handedOver); err != nil {
		t.Fatal(err)
	}
	t.Logf("%s answers after %s", id, time.Since(began).Round(time.Millisecond))
}

func (p *containerProof) checkPair(id string, seen map[string]bool) {
	if !p.l.(containerLauncher).selinux || p.ownDocker {
		return
	}
	level := liveSELinuxPair(p.t, p.ctx, id)
	if seen[level] {
		p.t.Fatal("different workspaces share their private SELinux categories")
	}
	seen[level] = true
	assertOutsideLabels(p.t, p.outsideLabels)
}

func (p *containerProof) in(id, script string) (string, error) {
	return output(p.ctx, "docker", "exec", slotContainer(id), "bash", "-c", "cd "+filepath.Join(slotInside, "work")+" && "+script)
}

func (p *containerProof) checkUsage() {
	t, ctx, r := p.t, p.ctx, p.r
	in := p.in
	eventually(t, "the workspace's own Docker answers", func() bool { _, err := in("LIVE1", "docker version"); return err == nil })

	measuresUsage(t, r, "LIVE1", in)
	if _, err := in("LIVE1", "docker run --detach --name busy alpine sh -c 'while :; do :; done'"); err != nil {
		t.Fatal(err)
	}
	before, err := r.slots.usage(ctx, "LIVE1")
	time.Sleep(3 * time.Second)
	after, afterErr := r.slots.usage(ctx, "LIVE1")
	if used := after.CPUUsageUsec - before.CPUUsageUsec; err != nil || afterErr != nil || used < 2e6 {
		t.Errorf("a container that the workspace started used %d us of processor time in 3 s: %v %v", used, err, afterErr)
	}
	if _, err := in("LIVE1", "docker rm --force busy"); err != nil {
		t.Error(err)
	}

}
func (p *containerProof) checkIsolation() {
	t, ctx, layout, l := p.t, p.ctx, p.layout, p.l
	in := p.in
	otherIP, err := output(ctx, "docker", "inspect", "--format", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}", slotContainer("LIVE2"))
	if err != nil || otherIP == "" {
		t.Fatal(otherIP, err)
	}
	if _, err := in("LIVE2", "(node -e 'require(\"http\").createServer((q,s)=>s.end(\"two\")).listen(3000)' >/dev/null 2>&1 &) ; sleep 1; curl -sf http://localhost:3000"); err != nil {
		t.Fatalf("a dev server inside a workspace: %v", err)
	}
	// Codex comes from SAM, which this test does without, unless this machine already has it.
	// Claude Code comes from npm.
	if err := l.Warm(ctx, "http://127.0.0.1:9"); err != nil && strings.Contains(err.Error(), "claude-code:") {
		t.Errorf("shared agents: %v", err)
	}
	p.checkNativeSystemdExecution()
	for name, check := range map[string]struct{ script, want string }{
		"has the shared agent at once":   {"claude --version >/dev/null && dirname $(command -v claude)", filepath.Join(layout.Agents(), "bin")},
		"cannot change the shared agent": {"touch " + filepath.Join(layout.Agents(), "x") + " 2>/dev/null || echo refused", "refused"},
		"is an ordinary user":            {"id -un", slotUserName},
		"cannot become root":             {"sudo -n id -u 2>/dev/null || echo refused", "refused"},
		"cannot forge network packets":   {"python3 -c 'import socket; socket.socket(socket.AF_PACKET, socket.SOCK_RAW)' 2>/dev/null || echo refused", "refused"},
		"writes files":                   {"echo hi > a && cat a", "hi"},
		"reaches the internet":           {"curl -s -o /dev/null -w '%{http_code}' https://www.google.com/generate_204", "204"},
		"runs a container":               {"docker run --rm alpine echo inside", "inside"},
		"shares its files with one":      {"echo shared > s && docker run --rm -v $PWD:/w alpine cat /w/s", "shared"},
		"reaches a published port":       {"docker run -d --rm -p 8088:80 nginx:alpine >/dev/null && sleep 2 && curl -s -o /dev/null -w '%{http_code}' http://localhost:8088", "200"},
		"builds and composes":            {"printf 'services:\\n  a:\\n    build:\\n      dockerfile_inline: |\\n        FROM alpine\\n        RUN echo built > /x\\n    command: cat /x\\n' > compose.yml && docker compose run --rm --quiet-pull a 2>/dev/null", "built"},
		"cannot see the machine's files": {"ls " + layout.State() + " 2>&1 | grep -c 'No such file'", "1"},
		"cannot see its neighbour":       {"ls " + layout.Slots() + " 2>&1 | grep -c 'No such file'", "1"},
		"cannot call its neighbour":      {"curl -s -m 3 http://" + otherIP + ":3000 || echo refused", "refused"},
		"has no cloud metadata":          {"curl -s -m 3 http://169.254.169.254/ || echo unreachable", "unreachable"},
		"cannot undo that":               {"ip route del unreachable 169.254.0.0/16 2>/dev/null; curl -s -m 3 http://169.254.169.254/ || echo unreachable", "unreachable"},
		"has none in its containers":     {"docker run --rm alpine nc -z -w 3 169.254.169.254 80 && echo reachable || echo unreachable", "unreachable"},
	} {
		t.Run(name, func(t *testing.T) {
			got, err := in("LIVE1", check.script)
			if lines := strings.Split(got, "\n"); err != nil || lines[len(lines)-1] != check.want {
				t.Errorf("got %q (%v), want %q", got, err, check.want)
			}
		})
	}
}

func (p *containerProof) checkSecretAndBroker() {
	t, ctx, r := p.t, p.ctx, p.r

	brokered := p.brokered
	// No process the chat could read, and no file in the workspace, holds the slot secret's value.
	// The probe gets the value on its input, so it is in no environment or argument list while the
	// scan runs; the scan skips its own shell, which docker exec gave the container's environment,
	// as a chat never gets it. A process started with a known variable proves the scan reads.
	probe := exec.CommandContext(ctx, "docker", "exec", "-i", slotContainer("LIVE1"), "bash", "-c", `read -r secret
(env -i SAM_PROBE=1 sleep 30 >/dev/null 2>&1 &)
for i in $(seq 100); do grep -qsx SAM_PROBE=1 --null-data /proc/[0-9]*/environ && break; sleep 0.1; done
for p in /proc/[0-9]*; do
  case ${p#/proc/} in $$) continue;; esac
  tr '\0' '\n' 2>/dev/null <$p/environ; tr '\0' '\n' 2>/dev/null <$p/cmdline
done > /tmp/scan
echo "${#secret} $(grep -cF -- "$secret" /tmp/scan) $(grep -cx SAM_PROBE=1 /tmp/scan) $(grep -rlsF -- "$secret" `+slotInside+` | wc -l)"`)
	probe.Stdin = strings.NewReader(r.slots.get("LIVE1").Secret + "\n")
	// Only counts come back, never the value.
	if got, err := probe.Output(); err != nil || strings.TrimSpace(string(got)) != "64 0 1 0" {
		t.Errorf("secret length, processes with it, the probe, files with it: %q %v (want 64 0 1 0)", got, err)
	}
	select {
	case path := <-brokered:
		if !strings.HasPrefix(path, "/slots/LIVE") {
			t.Errorf("the broker got %s", path)
		}
	case <-time.After(30 * time.Second):
		t.Error("the agent never reached the broker")
	}

}
func (p *containerProof) shielded(id string) bool {
	t, r := p.t, p.r
	path := "/api/workspaces/" + id + "/mcp-token/renew"
	body := map[string]string{"nodeId": r.id.NodeID, "nodeToken": r.slots.get(id).Secret, "mcpToken": "mcp-" + id}
	if got := call(r.broker, "POST", "/slots/"+id+path, "workspace-token", nil, body).Code; got != http.StatusOK {
		t.Errorf("renewal for %s was not passed on: %d", id, got)
	}
	calls := r.sam.calls(path)
	return len(calls) > 0 && strings.Contains(calls[len(calls)-1].body, `"slotSecretShielded":true`)
}
func (p *containerProof) checkRestart() {
	t, ctx, r := p.t, p.ctx, p.r
	in := p.in

	if !r.slots.get("LIVE1").SecretShielded {
		t.Error("a container slot is not recorded as keeping its secret from the chat")
	}
	if !p.shielded("LIVE1") {
		t.Error("SAM was not told a container slot is shielded")
	}
	if err := r.slots.change("LIVE1", func(s *Slot) { s.SecretShielded = false }); err != nil {
		t.Fatal(err)
	}
	if p.shielded("LIVE1") {
		t.Error("SAM was told a slot from an earlier agent is shielded")
	}

	// A reboot, or Docker's own update, ends the containers. Files and inner images stay.
	ended := []string{"kill", slotContainer("LIVE1"), innerDocker("LIVE1")}
	if p.ownDocker {
		ended = ended[:2]
	}
	if err := command(ctx, "docker", ended...); err != nil {
		t.Fatal(err)
	}
	r.slots.settle(ctx)
	eventually(t, "the workspace is back with its files and images", func() bool {
		got, err := in("LIVE1", "cat a && docker images -q alpine | wc -l && (curl -s -m 3 http://169.254.169.254/ || echo closed)")
		return err == nil && got == "hi\n1\nclosed"
	})
	if p.shielded("LIVE1") {
		t.Error("a restart made SAM count the earlier slot as shielded")
	}
}
func (p *containerProof) checkSleepWake() {
	t, ctx, layout, r := p.t, p.ctx, p.layout, p.r
	in := p.in
	// Asleep, and awake under a new id: the same folder, the same path, and nothing of Docker stays.
	if err := errors.Join(r.slots.markDeleting("LIVE1", "", true), r.slots.remove(ctx, "LIVE1")); err != nil {
		t.Fatal(err)
	}
	if left, err := output(ctx, "docker", "ps", "--all", "--quiet", "--filter", "name="+slotContainer("LIVE1")); err != nil || left != "" {
		t.Errorf("a sleeping workspace still has containers: %q %v", left, err)
	}
	p.checkOwnDockerEnded("LIVE1")
	r.slots.tidy(ctx, keptRules{Days: 7, DiskPercent: 100})
	if kept := r.slots.kept(); len(kept) != 1 || kept[0].Bytes < 4096 {
		t.Errorf("kept: %+v", kept)
	}
	woken, _, err := r.slots.allocate(createRequest{WorkspaceID: "LIVE3", ProjectID: "P", Continues: "LIVE1"})
	if err != nil {
		t.Fatal(err)
	}
	began := time.Now()
	if woken, err = r.slots.continueFiles(ctx, woken); err == nil {
		err = r.slots.start(ctx, woken)
	}
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("a sleeping workspace answers after %s", time.Since(began).Round(time.Millisecond))
	if got, err := in("LIVE3", "cat a && pwd && touch new && echo $WORKSPACE_FILES_KEPT"); err != nil || got != "hi\n/workspaces/work\ntrue" {
		t.Errorf("the woken workspace: %q %v", got, err)
	}
	if !p.shielded("LIVE3") {
		t.Error("SAM was not told the new slot that continues the earlier one is shielded")
	}
	if err := r.slots.remove(ctx, "LIVE3"); err != nil {
		t.Fatal(err)
	}
	r.slots.tidy(ctx, keptRules{Days: 7, Forget: []string{"LIVE1"}})
	if _, err := os.Stat(layout.SlotDir("LIVE1")); !os.IsNotExist(err) {
		t.Error("the workspace's files are still there")
	}
	if _, err := in("LIVE2", "curl -sf http://localhost:3000"); err != nil {
		t.Errorf("deleting one workspace disturbed another: %v", err)
	}

}
func (p *containerProof) checkMachineRemoval() {
	t, ctx, l, r := p.t, p.ctx, p.l, p.r
	in := p.in

	outsideLabels := p.outsideLabels
	// SAM no longer knows this machine: nothing of a workspace runs, until SAM knows it again.
	if _, err := in("LIVE2", "echo hi > kept"); err != nil {
		t.Fatal(err)
	}
	if _, err := in("LIVE2", "docker run --rm -v selinux-proof:/proof alpine sh -c 'echo persisted > /proof/value'"); err != nil {
		t.Fatal(err)
	}
	beforeContainer, err := output(ctx, "docker", "inspect", "--format", "{{.Id}}", slotContainer("LIVE2"))
	if err != nil {
		t.Fatal(err)
	}
	r.slots.removed.Store(true)
	r.slots.settle(ctx)
	running, err := output(ctx, "docker", "ps", "--quiet", "--filter", "name="+slotContainer("LIVE2"))
	if err != nil || running != "" {
		t.Errorf("still running on a removed machine: %q %v", running, err)
	}
	p.checkOwnDockerEnded("LIVE2")
	r.slots.removed.Store(false)
	r.slots.settle(ctx)
	eventually(t, "the workspace is back once more", func() bool { got, err := in("LIVE2", "cat kept"); return err == nil && got == "hi" })
	eventually(t, "existing nested Docker data survives recreation", func() bool {
		got, err := in("LIVE2", "docker run --rm -v selinux-proof:/proof alpine cat /proof/value")
		return err == nil && got == "persisted"
	})
	afterContainer, err := output(ctx, "docker", "inspect", "--format", "{{.Id}}", slotContainer("LIVE2"))
	if err != nil || afterContainer == beforeContainer {
		t.Fatal("control did not recreate the workspace")
	}
	if l.(containerLauncher).selinux && !p.ownDocker {
		_ = liveSELinuxPair(t, ctx, "LIVE2")
		assertOutsideLabels(t, outsideLabels)
	}
}

func liveSELinuxPair(t *testing.T, ctx context.Context, id string) string {
	t.Helper()
	slot, err := output(ctx, "docker", "inspect", "--format", "{{.ProcessLabel}}", slotContainer(id))
	if err != nil {
		t.Fatal(err)
	}
	inner, err := output(ctx, "docker", "inspect", "--format", "{{.ProcessLabel}}", innerDocker(id))
	if err != nil {
		t.Fatal(err)
	}
	slotLevel, slotErr := validatedSlotLevel(slot)
	innerLevel, innerErr := validatedSlotLevel(inner)
	if slotErr != nil || innerErr != nil || slotLevel != innerLevel {
		t.Fatalf("workspace and nested Docker categories differ: %q/%q %v/%v", slotLevel, innerLevel, slotErr, innerErr)
	}
	slotContext, _ := selinux.NewContext(slot)
	innerContext, _ := selinux.NewContext(inner)
	if slotContext["type"] != "container_userns_t" || innerContext["type"] != "container_userns_t" {
		t.Fatal("workspace or rootless Docker process type changed")
	}
	assertLiveRootlessCredentials(t, ctx, id, innerLevel)
	return slotLevel
}

func assertOutsideLabels(t *testing.T, before map[string]string) {
	t.Helper()
	for target, label := range before {
		if after, err := selinux.LfileLabel(target); err != nil || after != label {
			t.Fatalf("relabel changed an outside target label: %q %v", after, err)
		}
	}
}

func assertLiveDockerClean(t *testing.T, ctx context.Context) {
	t.Helper()
	for _, kind := range [][]string{{"ps", "--all"}, {"volume", "ls"}, {"network", "ls"}} {
		left, err := output(ctx, "docker", append(kind, "--quiet", "--filter", "label="+machineLabel)...)
		if err != nil || left != "" {
			t.Errorf("left behind in docker %s: %q %v", kind[0], left, err)
		}
	}
}

func liveProofBroker(t *testing.T, ctx context.Context, l launcher, layout Layout, r *rig) chan string {
	t.Helper()
	listener, err := listenForLauncher(ctx, l, layout)
	if l.(containerLauncher).ownDocker && err == nil {
		err = listener.Close() // these chats have their own socket
		if err == nil {
			listener, err = listenForChats(l, layout)
		}
	}
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		defer listener.Close()
		if l.(containerLauncher).selinux {
			assertLiveBrokerListenerContext(t, listener)
		}
	})
	if l.(containerLauncher).selinux {
		assertLiveBrokerListenerContext(t, listener)
	}
	brokered := make(chan string, 100)
	go func() {
		_ = http.Serve(listener, http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
			select {
			case brokered <- req.URL.Path:
			default:
			}
			r.broker.ServeHTTP(w, req)
		}))
	}()

	return brokered
}
