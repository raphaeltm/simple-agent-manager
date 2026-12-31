package acp

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/config"
)

// fakeDocker runs what it is told on this machine: "containers" are folders below root, and every
// call is one line in calls. A file named after a command (run, exec) is sourced first, so a test
// can make that command fail or wait.
type fakeDocker struct {
	t      *testing.T
	path   string
	root   string
	hooks  string
	copies *AgentCopies
	store  string
}

func newFakeDocker(t *testing.T) *fakeDocker {
	t.Helper()
	dir := t.TempDir()
	f := &fakeDocker{t: t, path: filepath.Join(dir, "docker"), root: filepath.Join(dir, "containers"),
		hooks: filepath.Join(dir, "hooks"), store: filepath.Join(dir, "store")}
	for _, path := range []string{f.root, f.hooks} {
		if err := os.MkdirAll(path, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	script := fmt.Sprintf(`#!/usr/bin/env bash
command="$1"; shift
echo "$command $1 $2 $3" | head -1 >> %[1]q/calls
[ ! -f "%[1]s/$command" ] || . "%[1]s/$command"
case "$command" in
  pull) echo "Digest: sha256:$(printf '%%064d' 7)"; echo "Status: Image is up to date" ;;
  run) cd "$(mktemp -d -p %[2]q build.XXXXXX)" && exec bash -c "${@: -1}" ;;
  exec)
    while [[ "$1" == -* ]]; do [[ "$1" != -u ]] || shift; shift; done
    cd %[2]q/"$1" || exit 1
    shift; exec "$@" ;;
esac
`, f.hooks, f.root)
	if err := writeExecFixture(f.path, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	f.copies = f.newStore()
	return f
}

func (f *fakeDocker) newStore() *AgentCopies {
	return NewAgentCopies(AgentCopyConfig{Dir: f.store, PrepareTimeout: 10 * time.Second, InstallTimeout: 10 * time.Second})
}

func (f *fakeDocker) hook(command, script string) {
	f.t.Helper()
	path := filepath.Join(f.hooks, command)
	if script == "" {
		_ = os.Remove(path)
		return
	}
	if err := os.WriteFile(path, []byte(script), 0o600); err != nil {
		f.t.Fatal(err)
	}
}

func (f *fakeDocker) calls(prefix string) int {
	data, _ := os.ReadFile(filepath.Join(f.hooks, "calls"))
	count := 0
	for _, line := range strings.Split(string(data), "\n") {
		if strings.HasPrefix(line, prefix) {
			count++
		}
	}
	return count
}

func testAgentSpec(version string) agentCopySpec {
	return agentCopySpec{
		agent:   "agent",
		prepare: `set -eu; mkdir out; echo ` + version + ` > out/agent; head -c 300000 /dev/zero > out/data; tar -c -C out .`,
		receive: `set -eu; staging="$(mktemp -d "$PWD/.sam-agent-copy.XXXXXX")"; trap 'rm -rf "$staging"' EXIT
tar -x -f - -C "$staging"; trap - EXIT; echo "$staging"`,
		activate: `set -eu; mv "$1/agent" agent; rm -rf "$1"`,
	}
}

type testTarget struct {
	agentInstallTarget
	networkInstalls *int
}

func (f *fakeDocker) target(name string, spec agentCopySpec) testTarget {
	f.t.Helper()
	dir := filepath.Join(f.root, name)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		f.t.Fatal(err)
	}
	installs := new(int)
	return testTarget{networkInstalls: installs, agentInstallTarget: agentInstallTarget{
		dockerPath: f.path, containerID: name, spec: spec,
		installed: func() error { _, err := os.Stat(filepath.Join(dir, "agent")); return err },
		network: func() error {
			*installs++
			return os.WriteFile(filepath.Join(dir, "agent"), []byte("network\n"), 0o600)
		},
	}}
}

// ensure installs and waits for the preparation this may have started.
func (f *fakeDocker) ensure(target testTarget) string {
	f.t.Helper()
	source, err := f.copies.ensure(context.Background(), target.agentInstallTarget)
	if err != nil {
		f.t.Fatal(err)
	}
	f.waitPrepared()
	return source
}

func (f *fakeDocker) waitPrepared() {
	f.t.Helper()
	for deadline := time.Now().Add(15 * time.Second); time.Now().Before(deadline); time.Sleep(5 * time.Millisecond) {
		f.copies.mu.Lock()
		idle := len(f.copies.preparing) == 0
		f.copies.mu.Unlock()
		if idle {
			return
		}
	}
	f.t.Fatal("preparation did not end")
}

func (f *fakeDocker) agentIn(name string) string {
	data, _ := os.ReadFile(filepath.Join(f.root, name, "agent"))
	return strings.TrimSpace(string(data))
}

func (f *fakeDocker) stored() []string {
	entries, _ := os.ReadDir(f.store)
	names := make([]string, 0, len(entries))
	for _, entry := range entries {
		names = append(names, entry.Name())
	}
	return names
}

func (f *fakeDocker) noStaging(name string) {
	f.t.Helper()
	if left, _ := filepath.Glob(filepath.Join(f.root, name, ".sam-agent-copy.*")); len(left) != 0 {
		f.t.Fatalf("staging left behind: %v", left)
	}
}

func captureLogs(t *testing.T) *syncBuffer {
	t.Helper()
	logs := &syncBuffer{}
	previous := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(logs, nil)))
	t.Cleanup(func() { slog.SetDefault(previous) })
	return logs
}

type syncBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *syncBuffer) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

func TestAgentCopyServesLaterContainers(t *testing.T) {
	f := newFakeDocker(t)
	spec := testAgentSpec("one")
	first, second := f.target("first", spec), f.target("second", spec)
	if source := f.ensure(first); source != agentSourceNetwork || *first.networkInstalls != 1 {
		t.Fatalf("first container: %s, %d network installs", source, *first.networkInstalls)
	}
	if source := f.ensure(second); source != agentSourceCopy || *second.networkInstalls != 0 {
		t.Fatalf("second container: %s, %d network installs", source, *second.networkInstalls)
	}
	if got := f.agentIn("second"); got != "one" {
		t.Fatalf("second container runs %q", got)
	}
	f.noStaging("second")
	if source := f.ensure(second); source != agentSourcePresent {
		t.Fatalf("an installed agent was installed again: %s", source)
	}
	if f.calls("run") != 1 {
		t.Fatalf("prepared %d times", f.calls("run"))
	}
	// A stored copy survives a restart of the VM agent.
	f.copies = f.newStore()
	if source := f.ensure(f.target("third", spec)); source != agentSourceCopy {
		t.Fatalf("after a restart: %s", source)
	}
	for path, want := range map[string]os.FileMode{f.store: 0o700, filepath.Join(f.store, f.stored()[0]): 0o600} {
		info, err := os.Stat(path)
		if err != nil || info.Mode().Perm() != want {
			t.Fatalf("%s: mode %v, %v", path, info.Mode(), err)
		}
	}
}

func TestAgentCopyWithoutStoreInstallsFromNetwork(t *testing.T) {
	f := newFakeDocker(t)
	f.copies = nil
	target := f.target("one", testAgentSpec("one"))
	for _, want := range []string{agentSourceNetwork, agentSourcePresent} {
		if source, err := f.copies.ensure(context.Background(), target.agentInstallTarget); err != nil || source != want {
			t.Fatalf("source %q, %v; want %q", source, err, want)
		}
	}
	if *target.networkInstalls != 1 {
		t.Fatalf("%d network installs", *target.networkInstalls)
	}
}

func TestAgentCopyFallsBackToNetwork(t *testing.T) {
	for name, tc := range map[string]struct {
		arrange     func(f *fakeDocker, spec *agentCopySpec)
		level       string
		copyRemoved bool
	}{
		"damaged copy": {copyRemoved: true, level: "WARN", arrange: func(f *fakeDocker, _ *agentCopySpec) {
			f.rewriteStored(func(data []byte) []byte { data[len(data)/2] ^= 1; return data })
		}},
		// By where a file ends early, tar fails or sees a complete archive.
		"half-written copy": {copyRemoved: true, level: "WARN", arrange: func(f *fakeDocker, _ *agentCopySpec) {
			f.rewriteStored(func(data []byte) []byte { return data[:len(data)/2] })
		}},
		"copy with a damaged header": {copyRemoved: true, level: "WARN", arrange: func(f *fakeDocker, _ *agentCopySpec) {
			f.rewriteStored(func(data []byte) []byte { return append([]byte("damaged"), data[7:]...) })
		}},
		"copy without its padding": {copyRemoved: true, level: "WARN", arrange: func(f *fakeDocker, _ *agentCopySpec) {
			f.rewriteStored(func(data []byte) []byte { return data[:len(data)-512] })
		}},
		"unreadable copy": {level: "WARN", arrange: func(f *fakeDocker, _ *agentCopySpec) {
			path := filepath.Join(f.store, f.stored()[0])
			_ = os.Remove(path)
			_ = os.Mkdir(path, 0o700)
		}},
		"container cannot use it": {level: "INFO", arrange: func(_ *fakeDocker, spec *agentCopySpec) {
			spec.receive = "echo 'a musl image' >&2; exit 3"
		}},
		"unpacking fails": {level: "WARN", arrange: func(_ *fakeDocker, spec *agentCopySpec) {
			spec.receive = "echo 'no space left' >&2; exit 2"
		}},
		"container answers with another path": {level: "WARN", arrange: func(_ *fakeDocker, spec *agentCopySpec) {
			spec.receive, spec.activate = "cat >/dev/null; echo /etc", "touch activated"
		}},
		"activation fails": {level: "WARN", arrange: func(_ *fakeDocker, spec *agentCopySpec) {
			spec.activate = "rm -rf \"$1\"; echo 'belongs to something else' >&2; exit 1"
		}},
		"copied agent does not run": {level: "WARN", arrange: func(_ *fakeDocker, spec *agentCopySpec) {
			spec.activate = "rm -rf \"$1\""
		}},
		"copying hangs": {level: "WARN", arrange: func(f *fakeDocker, spec *agentCopySpec) {
			f.copies.cfg.InstallTimeout = 200 * time.Millisecond
			spec.receive = "exec sleep 30"
		}},
	} {
		t.Run(name, func(t *testing.T) {
			f := newFakeDocker(t)
			spec := testAgentSpec("one")
			f.ensure(f.target("first", spec))
			before := f.stored()
			if len(before) != 1 {
				t.Fatalf("stored: %v", before)
			}
			tc.arrange(f, &spec) // the id depends only on prepare, so the stored copy still matches
			f.hook("run", "exit 1")
			logs := captureLogs(t)
			target := f.target("second", spec)
			started := time.Now()
			if source := f.ensure(target); source != agentSourceNetwork || *target.networkInstalls != 1 {
				t.Fatalf("%s, %d network installs", source, *target.networkInstalls)
			}
			if time.Since(started) > 5*time.Second {
				t.Fatal("the fallback waited for a stuck copy")
			}
			if got := f.agentIn("second"); got != "network" {
				t.Fatalf("second container runs %q", got)
			}
			f.noStaging("second")
			if _, err := os.Stat(filepath.Join(f.root, "second", "activated")); err == nil {
				t.Fatal("a path the container chose was used")
			}
			if !strings.Contains(logs.String(), "level="+tc.level+" msg=\"Agent copy not used") {
				t.Fatalf("the reason was not logged as %s: %s", tc.level, logs)
			}
			if removed := len(f.stored()) == 0; removed != tc.copyRemoved {
				t.Fatalf("copy removed: %v", removed)
			}
		})
	}
}

func (f *fakeDocker) rewriteStored(change func([]byte) []byte) {
	f.t.Helper()
	path := filepath.Join(f.store, f.stored()[0])
	data, err := os.ReadFile(path)
	if err == nil {
		err = os.WriteFile(path, change(data), 0o600)
	}
	if err != nil {
		f.t.Fatal(err)
	}
}

func TestAgentCopyNetworkFailureIsReported(t *testing.T) {
	f := newFakeDocker(t)
	target := f.target("one", testAgentSpec("one"))
	want := errors.New("registry unreachable")
	target.network = func() error { return want }
	if _, err := f.copies.ensure(context.Background(), target.agentInstallTarget); !errors.Is(err, want) {
		t.Fatalf("got %v", err)
	}
	f.waitPrepared()
	if f.calls("run") != 0 {
		t.Fatal("prepared a copy although this VM cannot install the agent")
	}
}

func TestAgentCopyPreparationFailureIsLoggedAndRetried(t *testing.T) {
	f := newFakeDocker(t)
	spec := testAgentSpec("one")
	f.hook("run", "echo 'cpu shares not supported' >&2; exit 125")
	logs := captureLogs(t)
	f.ensure(f.target("first", spec))
	if out := logs.String(); !strings.Contains(out, "level=WARN msg=\"Agent copy not prepared") || !strings.Contains(out, "cpu shares not supported") {
		t.Fatalf("logs: %s", out)
	}
	if len(f.stored()) != 0 {
		t.Fatalf("stored after a failure: %v", f.stored())
	}
	f.hook("run", "")
	f.ensure(f.target("second", spec))
	if source := f.ensure(f.target("third", spec)); source != agentSourceCopy {
		t.Fatalf("third container: %s", source)
	}
}

func TestAgentCopyPreparationIsNotTiedToTheRequest(t *testing.T) {
	f := newFakeDocker(t)
	spec := testAgentSpec("one")
	f.hook("run", "sleep 0.3")
	ctx, cancel := context.WithCancel(context.Background())
	if _, err := f.copies.ensure(ctx, f.target("first", spec).agentInstallTarget); err != nil {
		t.Fatal(err)
	}
	cancel() // the chat that triggered the install ends
	f.waitPrepared()
	if source := f.ensure(f.target("second", spec)); source != agentSourceCopy {
		t.Fatalf("second container: %s", source)
	}
}

// The VM agent stops while one copy is being prepared and another one waits for its turn.
func TestAgentCopyStopEndsPreparations(t *testing.T) {
	f := newFakeDocker(t)
	f.hook("run", "exec sleep 30")
	other := testAgentSpec("one")
	other.agent = "other"
	for name, spec := range map[string]agentCopySpec{"a": testAgentSpec("one"), "b": other} {
		if _, err := f.copies.ensure(context.Background(), f.target(name, spec).agentInstallTarget); err != nil {
			t.Fatal(err)
		}
	}
	for deadline := time.Now().Add(5 * time.Second); f.calls("run") == 0; time.Sleep(5 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("no preparation started")
		}
	}
	removed := f.calls("rm --force " + agentCopyContainer)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	logs := captureLogs(t)
	f.copies.Stop(ctx)
	if ctx.Err() != nil {
		t.Fatal("preparations went on after the stop")
	}
	if got := f.calls("rm --force " + agentCopyContainer); got != removed+1 {
		t.Fatalf("Stop returned before the throwaway container was removed: %d removals, had %d", got, removed)
	}
	third := testAgentSpec("one")
	third.agent = "third"
	if source := f.ensure(f.target("c", third)); source != agentSourceNetwork {
		t.Fatalf("install during the shutdown: %s", source)
	}
	if f.calls("run") != 1 || len(f.stored()) != 0 || strings.Contains(logs.String(), "prepared; containers keep installing this agent from the network\" agent=third") {
		t.Fatalf("prepared after the stop: %d runs, stored %v, logs: %s", f.calls("run"), f.stored(), logs)
	}
}

// A Docker that does not answer must not hold up the VM agent's shutdown.
func TestAgentCopyStopWaitsNoLongerThanAllowed(t *testing.T) {
	f := newFakeDocker(t)
	f.hook("rm", "exec sleep 1")
	if _, err := f.copies.ensure(context.Background(), f.target("a", testAgentSpec("one")).agentInstallTarget); err != nil {
		t.Fatal(err)
	}
	for deadline := time.Now().Add(5 * time.Second); f.calls("rm") == 0; time.Sleep(5 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("no preparation started")
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	f.copies.Stop(ctx)
	f.copies.mu.Lock()
	unfinished := len(f.copies.preparing)
	f.copies.mu.Unlock()
	if unfinished != 1 {
		t.Fatal("Stop waited for Docker past its limit")
	}
	f.waitPrepared()
}

func TestAgentCopyPreparationTimesOut(t *testing.T) {
	f := newFakeDocker(t)
	f.copies.cfg.PrepareTimeout = 2 * time.Second
	f.hook("run", "exec sleep 30")
	started := time.Now()
	f.ensure(f.target("first", testAgentSpec("one")))
	if time.Since(started) > 10*time.Second || len(f.stored()) != 0 || f.calls("run") != 1 {
		t.Fatalf("took %v, stored %v, %d runs", time.Since(started), f.stored(), f.calls("run"))
	}
	if f.calls("rm --force "+agentCopyContainer) != 2 {
		t.Fatal("the throwaway container was not removed")
	}
}

func TestAgentCopyPreparationKeepsOneVersionAndNoLeftovers(t *testing.T) {
	f := newFakeDocker(t)
	f.ensure(f.target("first", testAgentSpec("one")))
	other := filepath.Join(f.store, "other-0123456789abcdef.00"+agentCopySuffix)
	for _, path := range []string{other, filepath.Join(f.store, agentCopyTmpPrefix+"123")} { // the second: a killed preparation
		if err := os.WriteFile(path, []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	next := testAgentSpec("two")
	target := f.target("second", next)
	if source := f.ensure(target); source != agentSourceNetwork {
		t.Fatalf("an older version was used: %s", source)
	}
	if source := f.ensure(f.target("third", next)); source != agentSourceCopy || f.agentIn("third") != "two" {
		t.Fatalf("third container: %s, %s", source, f.agentIn("third"))
	}
	names := f.stored()
	if len(names) != 2 || !strings.HasPrefix(names[0], next.id()+".") || names[1] != filepath.Base(other) {
		t.Fatalf("stored: %v", names)
	}
}

// The tag on this VM can be another image; the digest comes from the registry's answer.
func TestAgentCopyIsBuiltFromTheRegistrysImage(t *testing.T) {
	f := newFakeDocker(t)
	image, err := pullImageByDigest(context.Background(), f.path, config.DefaultDevcontainerImage)
	if want := "mcr.microsoft.com/devcontainers/typescript-node@sha256:" + strings.Repeat("0", 63) + "7"; err != nil || image != want {
		t.Fatalf("image %q, %v", image, err)
	}
	for name, hook := range map[string]string{"pull fails": "echo offline >&2; exit 1", "no digest": "echo done; exit 0"} {
		f.hook("pull", hook)
		f.ensure(f.target(strings.ReplaceAll(name, " ", "-"), testAgentSpec("one")))
		if f.calls("run") != 0 || len(f.stored()) != 0 {
			t.Fatalf("%s: prepared from an unverified image", name)
		}
	}
	f.hook("pull", "")
	f.hook("run", `printf '%s\n' "$@" > "`+f.hooks+`/run-args"`)
	f.ensure(f.target("pulled", testAgentSpec("one")))
	args, err := os.ReadFile(filepath.Join(f.hooks, "run-args"))
	if err != nil || !strings.Contains(string(args), "\n"+image+"\n") || strings.Contains(string(args), config.DefaultDevcontainerImage) {
		t.Fatalf("ran %s, %v", args, err)
	}
}

// Every preparation uses the same container name, and one copy per agent is enough.
func TestAgentCopyPreparesOneAtATime(t *testing.T) {
	f := newFakeDocker(t)
	lock := filepath.Join(f.hooks, "lock")
	f.hook("run", `mkdir "`+lock+`" || exit 1; sleep 0.3; rmdir "`+lock+`"`)
	other := testAgentSpec("one")
	other.agent = "other"
	for name, spec := range map[string]agentCopySpec{"a": testAgentSpec("one"), "b": testAgentSpec("one"), "c": other} {
		if _, err := f.copies.ensure(context.Background(), f.target(name, spec).agentInstallTarget); err != nil {
			t.Fatal(err)
		}
	}
	f.waitPrepared()
	if len(f.stored()) != 2 || f.calls("run") != 2 {
		t.Fatalf("stored %v in %d runs", f.stored(), f.calls("run"))
	}
}

func TestAgentCopyOfAnAgentThatFailsItsCheckIsNotKept(t *testing.T) {
	f := newFakeDocker(t)
	logs := captureLogs(t)
	spec, _ := npmAgentCopy(agentCommandInfo{command: "sh", installCmd: "true", validationCmd: "false", portablePackages: []string{"sh@1"}})
	f.ensure(f.target("first", spec))
	if len(f.stored()) != 0 || !strings.Contains(logs.String(), "failed its version check") {
		t.Fatalf("stored %v, logs %s", f.stored(), logs)
	}
}

func TestAgentCopyStopsWithItsChat(t *testing.T) {
	f := newFakeDocker(t)
	spec := testAgentSpec("one")
	f.ensure(f.target("first", spec))
	spec.receive = "touch ../receiving; exec sleep 30"
	target := f.target("second", spec)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() {
		for ctx.Err() == nil {
			if _, err := os.Stat(filepath.Join(f.root, "receiving")); err == nil {
				cancel()
			}
			time.Sleep(5 * time.Millisecond)
		}
	}()
	if _, err := f.copies.ensure(ctx, target.agentInstallTarget); !errors.Is(err, context.Canceled) || *target.networkInstalls != 0 {
		t.Fatalf("%v, %d network installs", err, *target.networkInstalls)
	}
}

// Ending the docker client would not end the script, which then changes the network install's folders.
func TestAgentCopyActivationIsNotCutShort(t *testing.T) {
	f := newFakeDocker(t)
	spec := testAgentSpec("one")
	f.ensure(f.target("first", spec))
	f.copies.cfg.InstallTimeout = 2 * time.Second
	spec.activate = "sleep 2.5; " + spec.activate
	if source := f.ensure(f.target("second", spec)); source != agentSourceCopy {
		t.Fatalf("source %s", source)
	}
}

func TestAgentCopyKeepsTheEndOfLongOutput(t *testing.T) {
	var out tailBuffer
	for range 100 {
		_, _ = out.Write([]byte(strings.Repeat("x", 100)))
	}
	_, _ = out.Write([]byte("the reason"))
	if len(out.data) != agentCopyErrorBytes || !strings.HasSuffix(out.String(), "the reason") {
		t.Fatalf("%d bytes: %s", len(out.data), out.String())
	}
}

// Without a usable origin nothing can be installed, but a runtime that is there still starts.
func TestCodexRuntimeAlreadyInstalledNeedsNoOrigin(t *testing.T) {
	f := newFakeDocker(t)
	t.Setenv("PATH", filepath.Dir(f.path)+":"+os.Getenv("PATH"))
	host := NewSessionHost(SessionHostConfig{GatewayConfig: GatewayConfig{
		ControlPlaneURL: "http://api.example.com", AgentCopies: f.copies,
		ContainerResolver: func() (string, error) { return "one", nil },
	}})
	t.Cleanup(host.Stop)
	info := agentCommandInfo{command: codexC2ReleaseRoot + "/current/bin/codex-acp", validationCmd: "check-version", verifyOnly: true}
	f.hook("exec", "exit 1")
	if err := host.ensureAgentInstalled(context.Background(), info); err == nil {
		t.Fatal("a missing runtime was accepted")
	}
	f.hook("exec", "exit 0")
	if err := host.ensureAgentInstalled(context.Background(), info); err != nil {
		t.Fatal(err)
	}
}

func TestAgentCopyLeavesTimeForTheNetworkInstall(t *testing.T) {
	f := newFakeDocker(t)
	spec := testAgentSpec("one")
	f.ensure(f.target("first", spec))
	spec.receive = "exec sleep 30"
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second) // well below InstallTimeout
	defer cancel()
	source, err := f.copies.ensure(ctx, f.target("second", spec).agentInstallTarget)
	if err != nil || source != agentSourceNetwork || ctx.Err() != nil {
		t.Fatalf("source %q, %v, %v", source, err, ctx.Err())
	}
}

func TestAgentCopyRestartRemovesUnfinishedFiles(t *testing.T) {
	f := newFakeDocker(t)
	f.ensure(f.target("first", testAgentSpec("one")))
	if err := os.WriteFile(filepath.Join(f.store, agentCopyTmpPrefix+"123"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	f.copies = f.newStore()
	if names := f.stored(); len(names) != 1 || !strings.HasSuffix(names[0], agentCopySuffix) {
		t.Fatalf("stored: %v", names)
	}
}

func TestAgentCopyNeedsFreeDiskSpace(t *testing.T) {
	f := newFakeDocker(t)
	f.copies.cfg.MinFreeBytes = 1 << 62
	logs := captureLogs(t)
	f.ensure(f.target("first", testAgentSpec("one")))
	if f.calls("run") != 0 || len(f.stored()) != 0 || !strings.Contains(logs.String(), "not enough disk") {
		t.Fatalf("runs %d, stored %v, logs %s", f.calls("run"), f.stored(), logs)
	}
}

func TestAgentCopyConcurrentContainers(t *testing.T) {
	f := newFakeDocker(t)
	spec := testAgentSpec("one")
	f.ensure(f.target("first", spec))
	// Both copies must be under way at once: each waits for the other's marker.
	spec.receive = `touch "../$(basename "$PWD").started"
for _ in $(seq 100); do [ -e ../a.started ] && [ -e ../b.started ] && break; sleep 0.05; done
[ -e ../a.started ] && [ -e ../b.started ] || exit 1
` + spec.receive
	// A network install elsewhere on the VM must not hold them up either.
	release, err := acquireAgentInstall(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	a, b := f.target("a", spec), f.target("b", spec)
	sources := make([]string, 4)
	var wg sync.WaitGroup
	for i, target := range []testTarget{a, b, a, b} { // two chats per container
		wg.Add(1)
		go func() {
			defer wg.Done()
			sources[i], _ = f.copies.ensure(context.Background(), target.agentInstallTarget)
		}()
	}
	wg.Wait()
	count := map[string]int{}
	for _, source := range sources {
		count[source]++
	}
	if count[agentSourceCopy] != 2 || count[agentSourcePresent] != 2 {
		t.Fatalf("sources: %v", sources)
	}
}

func TestAgentCopyWaitHonoursCancellation(t *testing.T) {
	f := newFakeDocker(t)
	target := f.target("one", testAgentSpec("one"))
	release, err := f.copies.lockContainer(context.Background(), "one")
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	if _, err := f.copies.ensure(ctx, target.agentInstallTarget); !errors.Is(err, context.DeadlineExceeded) || *target.networkInstalls != 0 {
		t.Fatalf("got %v", err)
	}
}

func TestAgentCopyThrowawayContainerIsIsolated(t *testing.T) {
	args := " " + strings.Join(agentCopyRunArgs(testAgentSpec("one"), "image@sha256:7", time.Minute), " ") + " "
	for _, want := range []string{" --entrypoint timeout image@sha256:7 --kill-after=10 60 bash -c ", " --rm ", " --cap-drop ALL ", " --security-opt no-new-privileges ", " --pull never ", " --log-driver none ", " --cpu-shares "} {
		if !strings.Contains(args, want) {
			t.Errorf("missing%s", want)
		}
	}
	for _, forbidden := range []string{" -v ", "--volume", "--mount", "--privileged", "docker.sock", "--network", "--env", " -e "} {
		if strings.Contains(args, forbidden) {
			t.Errorf("unexpected %s", forbidden)
		}
	}
}

func TestAgentCopyScriptsAndScope(t *testing.T) {
	for agent, portable := range map[string]bool{"claude-code": true, "openai-codex": true, "google-gemini": false, "opencode": false, "mistral-vibe": false, "amp": false} {
		for _, credential := range []string{"api-key", "oauth-token"} {
			info := getAgentCommandInfo(agent, credential)
			spec, ok := npmAgentCopy(info)
			if ok != portable {
				t.Errorf("%s/%s: copy=%v", agent, credential, ok)
			}
			// The list decides what a copy replaces, so it must be what the install installs.
			for _, pkg := range info.portablePackages {
				if !strings.Contains(info.installCmd, pkg) {
					t.Errorf("%s does not install %s", agent, pkg)
				}
			}
			if ok {
				checkShell(t, spec)
			}
		}
	}
	spec, err := codexRuntimeCopy("https://api.example.com", time.Minute, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	checkShell(t, spec)
	if _, err := codexRuntimeCopy("http://api.example.com", time.Minute, time.Second); err == nil {
		t.Fatal("accepted an origin without HTTPS")
	}
}

func checkShell(t *testing.T, spec agentCopySpec) {
	t.Helper()
	for shell, script := range map[string]string{"bash": spec.prepare, "sh": spec.receive + "\n" + spec.activate} {
		if out, err := exec.Command(shell, "-n", "-c", script).CombinedOutput(); err != nil {
			t.Errorf("%s: %s script: %v: %s", spec.agent, shell, err, out)
		}
	}
}

// The calls a chat start makes, for Codex npm packages and for SAM's Codex runtime: the first
// container installs from the network, the next one gets this VM's copy, and the session says so.
func TestEnsureAgentInstalledUsesTheCopy(t *testing.T) {
	for name, info := range map[string]agentCommandInfo{
		"npm packages":  {command: "agent", installCmd: "install-from-network", validationCmd: "check-version", portablePackages: []string{"agent@1.0.0"}},
		"Codex runtime": {command: codexC2ReleaseRoot + "/current/bin/codex-acp", validationCmd: "check-version", verifyOnly: true},
	} {
		t.Run(name, func(t *testing.T) {
			f := newFakeDocker(t)
			t.Setenv("PATH", filepath.Dir(f.path)+":"+os.Getenv("PATH"))
			f.hook("run", "echo archive; exit 0")
			// The scripts themselves run in real containers in agent_copy_integration_test.go.
			f.hook("exec", `while [[ "$1" == -* ]]; do [[ "$1" != -u ]] || shift; shift; done
cd "`+f.root+`/$1"
case "$#:$4" in
  *:*install-from-network*) echo network > agent ;;
  *:*sam-agent-copy.XXXXXX*) cat > /dev/null; echo /opt/.sam-agent-copy.abcdef ;;
  6:*) echo copy > agent ;;
  *:*check-version*) [ -e agent ] ;;
  *) echo network > agent ;;
esac
exit`)
			for _, container := range []string{"first", "second"} {
				if err := os.Mkdir(filepath.Join(f.root, container), 0o755); err != nil {
					t.Fatal(err)
				}
				recorder := &recordingErrorReporter{}
				host := NewSessionHost(SessionHostConfig{GatewayConfig: GatewayConfig{
					ControlPlaneURL: "https://api.example.com", AgentCopies: f.copies, ErrorReporter: recorder,
					ContainerResolver: func() (string, error) { return container, nil },
				}})
				t.Cleanup(host.Stop)
				if err := host.ensureAgentInstalled(context.Background(), info); err != nil {
					t.Fatal(err)
				}
				f.waitPrepared()
				want, source := "network", agentSourceNetwork
				if container == "second" {
					want, source = "copy", agentSourceCopy
				}
				if got := f.agentIn(container); got != want {
					t.Fatalf("%s container: agent from %q, want %q", container, got, want)
				}
				if len(recorder.reports) != 1 || recorder.reports[0].message != "Agent installed" || recorder.reports[0].context["source"] != source {
					t.Fatalf("%s container: session events %+v, want source %q", container, recorder.reports, source)
				}
				if _, ok := recorder.reports[0].context["durationMs"].(int64); !ok {
					t.Fatalf("no duration in %+v", recorder.reports[0].context)
				}
			}
		})
	}
}
