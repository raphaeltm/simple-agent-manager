package rootlessdocker

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/workspace/vm-agent/internal/config"
)

// fakeHost models the commands the host runs: the user database, the daemon, and the
// iptables OUTPUT chain. The metadata block is the real script setup.sh generates, run
// against a fake iptables that keeps the chain in a directory, so a test sees what the
// real sequence of commands leaves behind, not a scripted answer.
type fakeHost struct {
	mu              sync.Mutex
	users           map[string]string
	failUseradd     error
	setupErr        error
	setupArgs       []string
	setupScript     []byte
	commandCount    int
	dockerVerErr    error // when set, the daemon does not answer
	dockerVerArgs   []string
	dockerVerCalled int
	blockScript     string // the rendered block script
	binDir          string // holds the fake iptables and ip6tables
	iptState        string // the fake OUTPUT chain, one file per rule
}

func newFakeHost() *fakeHost {
	return &fakeHost{users: map[string]string{}}
}

// fakeIptables keeps each rule as a file named after it. -I appends to "inserts" and
// fails while "fail-insert" exists.
const fakeIptables = `#!/bin/sh
fam=$(basename "$0")
[ "$1" = "-w" ] && shift
op="$1"; chain="$2"; shift 2
if [ "$op" = "-I" ]; then shift; fi
key="$chain $*"
[ "$fam" = ip6tables ] && key="v6 $key"
file="$FAKE_IPT_STATE/rule-$(printf '%s' "$key" | tr -c 'A-Za-z0-9.-' '_')"
case "$op" in
  -C) [ -e "$file" ] || { echo "iptables: Bad rule" >&2; exit 1; } ;;
  -I) echo x >> "$FAKE_IPT_STATE/inserts"
      if [ -e "$FAKE_IPT_STATE/fail-insert" ]; then echo "iptables: permission denied" >&2; exit 4; fi
      printf '%s' "$key" > "$file" ;;
  *) exit 9 ;;
esac
`

// renderBlockScript runs setup.sh's own lines that derive the subordinate range and
// generate the block script, with the subuid file and the IPv6 probe pointed at test
// files, and writes the script to f.blockScript.
func (f *fakeHost) renderBlockScript(t *testing.T, subuid string, ipv6 bool) error {
	t.Helper()
	bash, err := exec.LookPath("bash")
	if err != nil {
		t.Skip("bash not available")
	}
	dir := t.TempDir()
	subuidFile := filepath.Join(dir, "subuid")
	if err := os.WriteFile(subuidFile, []byte(subuid), 0o644); err != nil {
		t.Fatal(err)
	}
	inet6 := filepath.Join(dir, "if_inet6")
	if ipv6 {
		if err := os.WriteFile(inet6, nil, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	lines := strings.Split(string(setupScript), "\n")
	start, end := -1, -1
	for i, l := range lines {
		if start < 0 && strings.HasPrefix(l, `subuid_range="$(awk`) {
			start = i
		}
		if start >= 0 && i > start && l == "SCRIPT" {
			end = i
			break
		}
	}
	if start < 0 || end < 0 {
		t.Fatal("block script generation not found in setup.sh")
	}
	var body []string
	sawPath := false
	for _, l := range lines[start : end+1] {
		switch {
		case l == "block_script="+MetadataBlockScript:
			sawPath = true
			continue
		case strings.HasPrefix(l, "install -d"):
			continue
		case strings.HasPrefix(l, `write_if_changed "$block_script" 0755 <<SCRIPT`):
			l = "cat <<SCRIPT"
		}
		l = strings.ReplaceAll(l, "/etc/subuid", subuidFile)
		l = strings.ReplaceAll(l, "/proc/net/if_inet6", inet6)
		body = append(body, l)
	}
	if !sawPath {
		t.Fatalf("setup.sh does not write the block script to %s", MetadataBlockScript)
	}
	script := "set -euo pipefail\nuser=sam-docker\nuid=1002\n" + strings.Join(body, "\n") + "\n"
	out, err := exec.Command(bash, "-c", script).Output()
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			return fmt.Errorf("%w: %s", err, exitErr.Stderr)
		}
		return err
	}
	return os.WriteFile(f.blockScript, out, 0o755)
}

func (f *fakeHost) installFakeIptables(t *testing.T) {
	t.Helper()
	f.binDir = t.TempDir()
	f.iptState = t.TempDir()
	f.blockScript = filepath.Join(t.TempDir(), "sam-docker-metadata-block.sh")
	for _, name := range []string{"iptables", "ip6tables"} {
		if err := os.WriteFile(filepath.Join(f.binDir, name), []byte(fakeIptables), 0o755); err != nil {
			t.Fatal(err)
		}
	}
}

// rules lists the rules in the fake OUTPUT chain.
func (f *fakeHost) rules(t *testing.T) map[string]bool {
	t.Helper()
	entries, err := os.ReadDir(f.iptState)
	if err != nil {
		t.Fatal(err)
	}
	rules := map[string]bool{}
	for _, e := range entries {
		if !strings.HasPrefix(e.Name(), "rule-") {
			continue
		}
		raw, err := os.ReadFile(filepath.Join(f.iptState, e.Name()))
		if err != nil {
			t.Fatal(err)
		}
		rules[string(raw)] = true
	}
	return rules
}

func (f *fakeHost) insertCount(t *testing.T) int {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(f.iptState, "inserts"))
	if errors.Is(err, os.ErrNotExist) {
		return 0
	}
	if err != nil {
		t.Fatal(err)
	}
	return strings.Count(string(raw), "x")
}

func (f *fakeHost) setFailInsert(t *testing.T, fail bool) {
	t.Helper()
	path := filepath.Join(f.iptState, "fail-insert")
	if !fail {
		_ = os.Remove(path)
		return
	}
	if err := os.WriteFile(path, nil, 0o644); err != nil {
		t.Fatal(err)
	}
}

func (f *fakeHost) removeAllRules(t *testing.T) {
	t.Helper()
	entries, err := os.ReadDir(f.iptState)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), "rule-") {
			_ = os.Remove(filepath.Join(f.iptState, e.Name()))
		}
	}
}

func (f *fakeHost) run(ctx context.Context, stdin []byte, name string, args ...string) ([]byte, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.commandCount++
	switch name {
	case "id":
		uid, ok := f.users[args[len(args)-1]]
		if !ok {
			return []byte("id: no such user"), errors.New("exit status 1")
		}
		return []byte(uid + "\n"), nil
	case "useradd":
		if f.failUseradd != nil {
			return []byte("useradd: cannot lock /etc/passwd"), f.failUseradd
		}
		f.users[args[len(args)-1]] = "1002"
		return nil, nil
	case "bash":
		f.setupArgs = append([]string(nil), args...)
		f.setupScript = stdin
		if f.setupErr != nil {
			return []byte("rootless Docker did not answer"), f.setupErr
		}
		return nil, nil
	case "docker":
		f.dockerVerArgs = append([]string(nil), args...)
		f.dockerVerCalled++
		if f.dockerVerErr != nil {
			return []byte("Cannot connect to the Docker daemon"), f.dockerVerErr
		}
		return []byte("29.10.2\n"), nil
	case f.blockScript:
		cmd := exec.CommandContext(ctx, name, args...)
		cmd.Env = append(os.Environ(), "PATH="+f.binDir+":"+os.Getenv("PATH"), "FAKE_IPT_STATE="+f.iptState)
		return cmd.CombinedOutput()
	}
	return nil, errors.New("unexpected command " + name)
}

const testSubuid = "other:100000:65536\nsam-docker:165536:65536\n"

func testSettings() config.DockerConfig {
	return config.DockerConfig{
		Mode:              config.DockerModeRootless,
		RootlessUser:      "sam-docker",
		RootlessNetwork:   "slirp4netns",
		WorkloadSlice:     "sam-workload.slice",
		DockerVersion:     "29.10.2",
		ContainerdVersion: "2.4.3",
	}
}

func preparedHost(t *testing.T, fake *fakeHost) *Host {
	t.Helper()
	host, err := prepare(context.Background(), testSettings(), fake.run)
	if err != nil {
		t.Fatalf("prepare: %v", err)
	}
	if fake.blockScript == "" {
		fake.installFakeIptables(t)
		if err := fake.renderBlockScript(t, testSubuid, false); err != nil {
			t.Fatalf("render block script: %v", err)
		}
	}
	host.blockScript = fake.blockScript
	return host
}

func TestPrepareCreatesTheDockerUserOnce(t *testing.T) {
	fake := newFakeHost()
	host := preparedHost(t, fake)
	if host.UID() != 1002 {
		t.Fatalf("uid = %d, want 1002", host.UID())
	}
	if host.DockerHost() != "unix:///run/user/1002/docker.sock" {
		t.Fatalf("DockerHost = %q", host.DockerHost())
	}
	// A restart finds the user and does not create it again.
	fake.failUseradd = errors.New("must not be called")
	if again := preparedHost(t, fake); again.UID() != 1002 {
		t.Fatalf("second prepare uid = %d", again.UID())
	}
}

func TestPrepareFailsWhenTheUserCannotBeCreated(t *testing.T) {
	fake := newFakeHost()
	fake.failUseradd = errors.New("exit status 1")
	_, err := prepare(context.Background(), testSettings(), fake.run)
	if err == nil || !strings.Contains(err.Error(), "create Docker user sam-docker") {
		t.Fatalf("err = %v", err)
	}
}

func TestPrepareRefusesARootDockerUser(t *testing.T) {
	fake := newFakeHost()
	fake.users["sam-docker"] = "0"
	if _, err := prepare(context.Background(), testSettings(), fake.run); err == nil || !strings.Contains(err.Error(), "is root") {
		t.Fatalf("err = %v", err)
	}
}

func TestSetupRunsTheEmbeddedScriptWithTheNodeSettings(t *testing.T) {
	fake := newFakeHost()
	host := preparedHost(t, fake)
	if err := host.Setup(context.Background()); err != nil {
		t.Fatal(err)
	}
	want := []string{"-s", "--", "sam-docker", "slirp4netns", "sam-workload.slice", "29.10.2", "2.4.3"}
	if strings.Join(fake.setupArgs, " ") != strings.Join(want, " ") {
		t.Fatalf("setup args = %v, want %v", fake.setupArgs, want)
	}
	if string(fake.setupScript) != string(setupScript) || len(setupScript) == 0 {
		t.Fatal("setup did not feed the embedded script on stdin")
	}
}

func TestReportBeforeSetupIsNotReported(t *testing.T) {
	fake := newFakeHost()
	host := preparedHost(t, fake)
	before := fake.commandCount
	mode, problem := host.Report(context.Background())
	if mode != "" || problem != "" {
		t.Fatalf("Report before setup = (%q, %q), want empty", mode, problem)
	}
	if fake.commandCount != before {
		t.Fatal("Report before setup must not touch the host")
	}
}

func TestReportKeepsASetupFailure(t *testing.T) {
	fake := newFakeHost()
	fake.setupErr = errors.New("exit status 1")
	host := preparedHost(t, fake)
	if err := host.Setup(context.Background()); err == nil {
		t.Fatal("setup must fail")
	}
	mode, problem := host.Report(context.Background())
	if mode != Mode || !strings.Contains(problem, "rootless Docker setup failed") || !strings.Contains(problem, "did not answer") {
		t.Fatalf("Report = (%q, %q)", mode, problem)
	}
	// A failed setup stays the reported problem until the agent restarts, so a later
	// good metadata check cannot hide it.
	if mode2, problem2 := host.Report(context.Background()); mode2 != Mode || problem2 != problem {
		t.Fatalf("second Report = (%q, %q)", mode2, problem2)
	}
}

func TestMetadataBlockIsAddedVerifiedAndRestored(t *testing.T) {
	fake := newFakeHost()
	host := preparedHost(t, fake)
	if err := host.Setup(context.Background()); err != nil {
		t.Fatal(err)
	}
	if err := host.EnsureMetadataBlock(context.Background()); err != nil {
		t.Fatal(err)
	}
	// The Docker user, and its subordinate range from the subuid file (not another
	// user's range on the line before it).
	wantRules := []string{
		"OUTPUT -m owner --uid-owner 1002 -d 169.254.169.254 -j DROP",
		"OUTPUT -m owner --uid-owner 1002 -d 169.254.42.42 -j DROP",
		"OUTPUT -m owner --uid-owner 165536-231071 -d 169.254.169.254 -j DROP",
		"OUTPUT -m owner --uid-owner 165536-231071 -d 169.254.42.42 -j DROP",
	}
	rules := fake.rules(t)
	for _, want := range wantRules {
		if !rules[want] {
			t.Fatalf("rule %q not added; rules = %v", want, rules)
		}
	}
	if len(rules) != len(wantRules) {
		t.Fatalf("rules = %v, want only %v (no IPv6 on this VM)", rules, wantRules)
	}
	if mode, problem := host.Report(context.Background()); mode != Mode || problem != "" {
		t.Fatalf("healthy Report = (%q, %q)", mode, problem)
	}
	// Existing rules are not added twice.
	if got := fake.insertCount(t); got != len(wantRules) {
		t.Fatalf("insert count = %d, want %d", got, len(wantRules))
	}

	// Something flushes the chain (a reboot, a firewall reload): the next report
	// puts the rules back and stays healthy.
	fake.removeAllRules(t)
	if mode, problem := host.Report(context.Background()); mode != Mode || problem != "" {
		t.Fatalf("Report after flush = (%q, %q)", mode, problem)
	}
	if got := fake.insertCount(t); len(fake.rules(t)) != len(wantRules) || got != 2*len(wantRules) {
		t.Fatalf("rules not restored; rules = %v inserts = %d", fake.rules(t), got)
	}
}

func TestMetadataBlockCoversIPv6WhenTheVMHasIt(t *testing.T) {
	fake := newFakeHost()
	fake.installFakeIptables(t)
	if err := fake.renderBlockScript(t, testSubuid, true); err != nil {
		t.Fatal(err)
	}
	host := preparedHost(t, fake)
	if err := host.EnsureMetadataBlock(context.Background()); err != nil {
		t.Fatal(err)
	}
	rules := fake.rules(t)
	for _, want := range []string{
		"v6 OUTPUT -m owner --uid-owner 1002 -d fd20:ce::254 -j DROP",
		"v6 OUTPUT -m owner --uid-owner 165536-231071 -d fd20:ce::254 -j DROP",
	} {
		if !rules[want] {
			t.Fatalf("rule %q not added; rules = %v", want, rules)
		}
	}
	if len(rules) != 6 {
		t.Fatalf("rules = %v, want four IPv4 and two IPv6", rules)
	}
}

// Without the subordinate range the block would miss ids the Docker user can take, so
// setup fails closed (and writes no script) rather than blocking only the user's own id.
func TestMetadataBlockFailsClosedWithoutASubordinateRange(t *testing.T) {
	fake := newFakeHost()
	fake.installFakeIptables(t)
	err := fake.renderBlockScript(t, "other:100000:65536\n", false)
	if err == nil || !strings.Contains(err.Error(), "no subordinate uid range for sam-docker") {
		t.Fatalf("render err = %v, want a subordinate range failure", err)
	}
	if _, statErr := os.Stat(fake.blockScript); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("a block script was written without the range: %v", statErr)
	}
}

// A daemon that stops answering after setup (restart limit, lost socket) is reported
// once it has missed DaemonCheckFailures checks in a row, so the node takes no work it
// cannot run, and one slow answer does not take the node out of placement.
func TestReportNamesADaemonThatStoppedAnswering(t *testing.T) {
	fake := newFakeHost()
	host := preparedHost(t, fake)
	if err := host.Setup(context.Background()); err != nil {
		t.Fatal(err)
	}
	if _, problem := host.Report(context.Background()); problem != "" {
		t.Fatalf("healthy Report problem = %q", problem)
	}
	// It must ask the node's own rootless socket, not root's daemon.
	wantArgs := []string{"-H", "unix:///run/user/1002/docker.sock", "version", "--format", "{{.Server.Version}}"}
	if strings.Join(fake.dockerVerArgs, " ") != strings.Join(wantArgs, " ") {
		t.Fatalf("docker args = %v, want %v", fake.dockerVerArgs, wantArgs)
	}
	fake.mu.Lock()
	fake.dockerVerErr = errors.New("exit status 1")
	fake.mu.Unlock()
	for i := 1; i < config.DefaultDaemonCheckFailures; i++ {
		if mode, problem := host.Report(context.Background()); mode != Mode || problem != "" {
			t.Fatalf("Report after %d missed answers = (%q, %q), want no problem yet", i, mode, problem)
		}
	}
	mode, problem := host.Report(context.Background())
	if mode != Mode || !strings.Contains(problem, "has not answered 3 checks in a row") {
		t.Fatalf("Report = (%q, %q), want a daemon problem", mode, problem)
	}
	// One good answer clears it and starts the count again.
	fake.mu.Lock()
	fake.dockerVerErr = nil
	fake.mu.Unlock()
	if _, problem := host.Report(context.Background()); problem != "" {
		t.Fatalf("Report after recovery = %q", problem)
	}
	fake.mu.Lock()
	fake.dockerVerErr = errors.New("exit status 1")
	fake.mu.Unlock()
	if _, problem := host.Report(context.Background()); problem != "" {
		t.Fatalf("one missed answer after recovery reported %q", problem)
	}
}

func TestMetadataBlockThatCannotBeAppliedFailsClosed(t *testing.T) {
	fake := newFakeHost()
	host := preparedHost(t, fake)
	fake.setFailInsert(t, true)
	if err := host.Setup(context.Background()); err != nil {
		t.Fatal(err)
	}
	if err := host.EnsureMetadataBlock(context.Background()); err == nil || !strings.Contains(err.Error(), "permission denied") {
		t.Fatalf("EnsureMetadataBlock err = %v", err)
	}
	// A missing block is reported at once: it is never debounced.
	mode, problem := host.Report(context.Background())
	if mode != Mode || !strings.Contains(problem, "metadata block") {
		t.Fatalf("Report = (%q, %q), want a metadata problem", mode, problem)
	}
	// Once the rule can be applied, the problem clears.
	fake.setFailInsert(t, false)
	if mode, problem := host.Report(context.Background()); mode != Mode || problem != "" {
		t.Fatalf("Report after recovery = (%q, %q)", mode, problem)
	}
}

// An insert that iptables accepts but that does not take (the check still fails) is
// caught by the script's own check after adding.
func TestMetadataBlockScriptChecksEveryRuleAfterAddingIt(t *testing.T) {
	fake := newFakeHost()
	host := preparedHost(t, fake)
	broken := strings.Replace(fakeIptables, `printf '%s' "$key" > "$file" ;;`, `: ;;`, 1)
	if broken == fakeIptables {
		t.Fatal("could not break the fake insert")
	}
	if err := os.WriteFile(filepath.Join(fake.binDir, "iptables"), []byte(broken), 0o755); err != nil {
		t.Fatal(err)
	}
	err := host.EnsureMetadataBlock(context.Background())
	if err == nil || !strings.Contains(err.Error(), "metadata block for uid 1002 to 169.254.169.254 (iptables) is missing after adding it") {
		t.Fatalf("EnsureMetadataBlock err = %v", err)
	}
}

func TestUnavailableHostFailsEveryStepAndReportsWhy(t *testing.T) {
	u := Unavailable{Err: errors.New("create Docker user sam-docker: exit status 1")}
	if err := u.Setup(context.Background()); err == nil {
		t.Fatal("Setup must fail")
	}
	if err := u.EnsureMetadataBlock(context.Background()); err == nil {
		t.Fatal("EnsureMetadataBlock must fail")
	}
	mode, problem := u.Report(context.Background())
	if mode != Mode || !strings.Contains(problem, "rootless Docker unavailable") {
		t.Fatalf("Report = (%q, %q)", mode, problem)
	}
}

func TestProblemIsClippedToTheStoredLength(t *testing.T) {
	long := strings.Repeat("x", maxProblemLength*3)
	u := Unavailable{Err: errors.New(long)}
	if _, problem := u.Report(context.Background()); len(problem) > maxProblemLength {
		t.Fatalf("problem length = %d, want <= %d", len(problem), maxProblemLength)
	}
}

// The embedded script is what every rootless node runs as root; it must at least parse.
func TestSetupScriptParses(t *testing.T) {
	bash, err := exec.LookPath("bash")
	if err != nil {
		t.Skip("bash not available")
	}
	cmd := exec.Command(bash, "-n")
	cmd.Stdin = strings.NewReader(string(setupScript))
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("bash -n setup.sh: %v: %s", err, out)
	}
}

// extractShellFunc pulls a top-level `name() { ... }` definition (closing brace at
// column 0) out of the embedded script, so a test exercises the real function rather
// than a copy that could drift from it.
func extractShellFunc(t *testing.T, name string) string {
	t.Helper()
	lines := strings.Split(string(setupScript), "\n")
	start := -1
	indent := ""
	for i, l := range lines {
		if strings.TrimLeft(l, " ") == name+"() {" {
			start = i
			indent = l[:len(l)-len(strings.TrimLeft(l, " "))]
			break
		}
	}
	if start < 0 {
		t.Fatalf("function %s() not found in setup.sh", name)
	}
	for i := start + 1; i < len(lines); i++ {
		if lines[i] == indent+"}" {
			return strings.Join(lines[start:i+1], "\n")
		}
	}
	t.Fatalf("no closing brace for %s()", name)
	return ""
}

// installed_matches is the predicate that both the fast-path skip and the post-install
// verify use to decide whether an installed apt version satisfies the pin. Its failure
// modes are a false accept (a wrong version passes, defeating the pin) or a false reject
// (the right version fails, so a correct node refuses workspaces). Exercise the real
// function from the script against the version shapes Docker's repo actually produces.
func TestSetupInstalledMatchesPredicate(t *testing.T) {
	bash, err := exec.LookPath("bash")
	if err != nil {
		t.Skip("bash not available")
	}
	fn := extractShellFunc(t, "installed_matches")
	cases := []struct {
		installed string
		pin       string
		want      bool
	}{
		{"5:29.10.2-1~ubuntu.24.04~noble", "29.10.2", true},   // docker-ce, with epoch
		{"2.4.3-1~ubuntu.24.04~noble", "2.4.3", true},         // containerd.io, no epoch
		{"5:29.10.1-1~ubuntu.24.04~noble", "29.10.2", false},  // a different patch release
		{"5:29.10.20-1~ubuntu.24.04~noble", "29.10.2", false}, // must not prefix-match 29.10.2 -> 29.10.20
		{"2.4.30-1~ubuntu.24.04~noble", "2.4.3", false},       // same, no epoch
		{"", "29.10.2", false},                                // nothing installed
	}
	for _, tc := range cases {
		script := fn + "\nif installed_matches \"$1\" \"$2\"; then echo yes; else echo no; fi\n"
		cmd := exec.Command(bash, "-c", script, "bash", tc.installed, tc.pin)
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("run installed_matches(%q,%q): %v: %s", tc.installed, tc.pin, err, out)
		}
		got := strings.TrimSpace(string(out)) == "yes"
		if got != tc.want {
			t.Fatalf("installed_matches(%q, %q) = %v, want %v", tc.installed, tc.pin, got, tc.want)
		}
	}
}

// replaces_installed decides whether a package install replaces the binaries a running
// daemon was started from. A false negative leaves the old daemon running under a new
// pin; a false positive restarts a fresh node's daemon for nothing.
func TestSetupReplacesInstalledPredicate(t *testing.T) {
	bash, err := exec.LookPath("bash")
	if err != nil {
		t.Skip("bash not available")
	}
	fns := extractShellFunc(t, "installed_matches") + "\n" + extractShellFunc(t, "replaces_installed")
	const ce, ctr = "5:29.10.2-1~ubuntu.24.04~noble", "2.4.3-1~ubuntu.24.04~noble"
	cases := []struct {
		name, ce, ctr string
		want          bool
	}{
		{"fresh node: nothing installed", "", "", false},
		{"both already at the pins", ce, ctr, false},
		{"docker-ce pin changed", "5:29.10.1-1~ubuntu.24.04~noble", ctr, true},
		{"containerd.io pin changed", ce, "2.4.2-1~ubuntu.24.04~noble", true},
		{"docker-ce at the pin, containerd.io missing", ce, "", false},
		{"docker-ce changed, containerd.io missing", "5:29.10.1-1~ubuntu.24.04~noble", "", true},
	}
	for _, tc := range cases {
		script := fns + "\nif replaces_installed \"$1\" \"$2\" 29.10.2 2.4.3; then echo yes; else echo no; fi\n"
		out, err := exec.Command(bash, "-c", script, "bash", tc.ce, tc.ctr).CombinedOutput()
		if err != nil {
			t.Fatalf("%s: %v: %s", tc.name, err, out)
		}
		if got := strings.TrimSpace(string(out)) == "yes"; got != tc.want {
			t.Fatalf("%s: replaces_installed = %v, want %v", tc.name, got, tc.want)
		}
	}
}

// The script's own call site, run with dpkg-query stubbed: a changed pin on an installed
// node must persist the daemon restart marker, and it must do so before the packages
// are replaced, so a run that dies during the install still restarts on the next run.
func TestSetupMarksTheDaemonForRestartBeforeReplacingPinnedPackages(t *testing.T) {
	bash, err := exec.LookPath("bash")
	if err != nil {
		t.Skip("bash not available")
	}
	script := string(setupScript)
	lines := strings.Split(script, "\n")
	start, end := -1, -1
	for i, l := range lines {
		if strings.TrimSpace(l) == "if replaces_installed \\" {
			start = i
		}
		if start >= 0 && i > start && strings.TrimSpace(l) == "fi" {
			end = i
			break
		}
	}
	if start < 0 || end < 0 {
		t.Fatal("replaces_installed call site not found in setup.sh")
	}
	callSite := strings.Join(lines[start:end+1], "\n")
	if strings.Index(script, callSite) > strings.Index(script, "apt-get install -y -qq --allow-downgrades") {
		t.Fatal("the daemon restart marker is set after the pinned packages are installed")
	}
	fns := extractShellFunc(t, "installed_matches") + "\n" + extractShellFunc(t, "replaces_installed")
	run := func(installedCE string) string {
		t.Helper()
		dir := t.TempDir()
		harness := "set -euo pipefail\n" +
			"state_dir=\"$1\"; installed_ce=\"$2\"; docker_version=29.10.2; containerd_version=2.4.3; daemon_changed=0\n" +
			"log() { :; }\n" +
			"mark_daemon() { touch \"$state_dir/daemon-restart-pending\"; daemon_changed=1; }\n" +
			"dpkg-query() { case \"${@: -1}\" in docker-ce) echo \"$installed_ce\" ;; containerd.io) echo 2.4.3-1~ubuntu.24.04~noble ;; esac; }\n" +
			fns + "\n" + callSite + "\n" +
			"echo \"changed=$daemon_changed\"; [ -e \"$state_dir/daemon-restart-pending\" ] && echo marker\n" +
			"true\n"
		out, err := exec.Command(bash, "-c", harness, "bash", dir, installedCE).CombinedOutput()
		if err != nil {
			t.Fatalf("call site with docker-ce %q: %v: %s", installedCE, err, out)
		}
		return strings.TrimSpace(string(out))
	}
	if got := run("5:29.10.1-1~ubuntu.24.04~noble"); got != "changed=1\nmarker" {
		t.Fatalf("changed pin on an installed node: got %q, want the restart marker", got)
	}
	// Controls: the same pin, and a fresh node, leave the running daemon alone.
	if got := run("5:29.10.2-1~ubuntu.24.04~noble"); got != "changed=0" {
		t.Fatalf("unchanged pin: got %q, want no restart", got)
	}
	if got := run(""); got != "changed=0" {
		t.Fatalf("fresh node: got %q, want no restart", got)
	}
}

func TestSetupScriptInstallsTheDaemonUnit(t *testing.T) {
	script := string(setupScript)
	for _, want := range []string{
		"/etc/systemd/user/" + DaemonUnit + " ",
		"userctl enable " + DaemonUnit,
	} {
		if !strings.Contains(script, want) {
			t.Fatalf("setup.sh does not contain %q; DaemonUnit and the script disagree", want)
		}
	}
}

// pipeFiller prints far more than a pipe buffer (64 KiB on Linux) after its first lines,
// so a reader that stops early leaves the writer blocked and then killed by SIGPIPE.
const pipeFiller = `for i in $(seq 1 20000); do echo "filler line $i padding padding padding"; done`

// resolve_apt_version runs under set -euo pipefail. On staging a GCP node failed with
// exit status 141 here: the loop stopped at the first matching version while apt-cache
// was still writing, the writer died of SIGPIPE, and pipefail failed the whole setup.
// Drive the real function with a listing longer than a pipe buffer.
func TestSetupResolveAptVersionSurvivesALongListing(t *testing.T) {
	bash, err := exec.LookPath("bash")
	if err != nil {
		t.Skip("bash not available")
	}
	fn := extractShellFunc(t, "resolve_apt_version")
	script := "set -euo pipefail\n" +
		"apt-cache() { echo ' docker-ce | 5:29.10.3-1~ubuntu.24.04~noble | https://x stable/amd64 Packages'; " +
		"echo ' docker-ce | 5:29.10.2-1~ubuntu.24.04~noble | https://x stable/amd64 Packages'; " + pipeFiller + "; }\n" +
		fn + "\n" +
		"pin=\"$(resolve_apt_version docker-ce 29.10.2)\"\necho \"pin=$pin\"\n"
	out, err := exec.Command(bash, "-c", script).CombinedOutput()
	if err != nil {
		t.Fatalf("resolve_apt_version failed on a long listing: %v: %s", err, tail(out))
	}
	if got := strings.TrimSpace(string(out)); got != "pin=5:29.10.2-1~ubuntu.24.04~noble" {
		t.Fatalf("resolve_apt_version = %q, want the 29.10.2 line", got)
	}
}

// The key-fingerprint line has the same shape: a reader that exits at the first match.
// Run the script's own line against a gpg that writes more than a pipe buffer.
func TestSetupKeyFingerprintSurvivesLongGpgOutput(t *testing.T) {
	bash, err := exec.LookPath("bash")
	if err != nil {
		t.Skip("bash not available")
	}
	var line string
	for _, l := range strings.Split(string(setupScript), "\n") {
		if strings.Contains(l, "got_fpr=\"$(gpg ") {
			line = strings.TrimSpace(l)
		}
	}
	if line == "" {
		t.Fatal("got_fpr line not found in setup.sh")
	}
	script := "set -euo pipefail\nkey_tmp=/dev/null\n" +
		"gpg() { echo 'pub:-:4096:1:8D81803C0EBFCD88:1487788586:::-:::scESA::::::23::0:'; " +
		"echo 'fpr:::::::::9DC858229FC7DD38854AE2D88D81803C0EBFCD88:'; " +
		"echo 'fpr:::::::::0000000000000000000000000000000000000000:'; " + pipeFiller + "; }\n" +
		line + "\necho \"fpr=$got_fpr\"\n"
	out, err := exec.Command(bash, "-c", script).CombinedOutput()
	if err != nil {
		t.Fatalf("fingerprint line failed on long gpg output: %v: %s", err, tail(out))
	}
	if got := strings.TrimSpace(string(out)); got != "fpr=9DC858229FC7DD38854AE2D88D81803C0EBFCD88" {
		t.Fatalf("fingerprint = %q, want the first fpr", got)
	}
}
