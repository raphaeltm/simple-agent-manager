package rootlessdocker

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/workspace/vm-agent/internal/config"
)

// fakeHost models the commands the host runs: the user database and the iptables
// OUTPUT chain. Each command reads and changes this state, so a test sees what the
// real sequence of commands leaves behind, not a scripted answer.
type fakeHost struct {
	mu              sync.Mutex
	users           map[string]string
	rules           map[string]bool
	failInsert      error
	failUseradd     error
	setupErr        error
	setupArgs       []string
	setupScript     []byte
	insertCount     int
	commandCount    int
	dockerVersion   string // what `docker version --format {{.Server.Version}}` returns
	dockerVerErr    error  // when set, that command fails
	dockerVerArgs   []string
	dockerVerCalled int
}

func newFakeHost() *fakeHost {
	return &fakeHost{users: map[string]string{}, rules: map[string]bool{}, dockerVersion: "29.10.2"}
}

func (f *fakeHost) run(_ context.Context, stdin []byte, name string, args ...string) ([]byte, error) {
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
		// serverVersion: docker -H <host> version --format {{.Server.Version}}
		f.dockerVerArgs = append([]string(nil), args...)
		f.dockerVerCalled++
		if f.dockerVerErr != nil {
			return []byte("Cannot connect to the Docker daemon"), f.dockerVerErr
		}
		return []byte(f.dockerVersion + "\n"), nil
	case "iptables", "ip6tables":
		// args: -w -C|-I OUTPUT [1] rule...
		op := args[1]
		rule := args[2:]
		if op == "-I" {
			rule = append([]string{rule[0]}, rule[2:]...)
		}
		key := strings.Join(rule, " ")
		if name == "ip6tables" {
			key = "v6 " + key
		}
		switch op {
		case "-C":
			if f.rules[key] {
				return nil, nil
			}
			return []byte("iptables: Bad rule"), errors.New("exit status 1")
		case "-I":
			f.insertCount++
			if f.failInsert != nil {
				return []byte("iptables: permission denied"), f.failInsert
			}
			f.rules[key] = true
			return nil, nil
		}
	}
	return nil, errors.New("unexpected command " + name)
}

func (f *fakeHost) removeAllRules() {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.rules = map[string]bool{}
}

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
	dir := t.TempDir()
	host.subuidFile = filepath.Join(dir, "subuid")
	if err := os.WriteFile(host.subuidFile, []byte("other:100000:65536\nsam-docker:165536:65536\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	host.inet6File = filepath.Join(dir, "no-ipv6")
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

func TestSetupCapturesTheServerVersionAndReportIncludesIt(t *testing.T) {
	fake := newFakeHost()
	fake.dockerVersion = "29.10.2"
	host := preparedHost(t, fake)
	if err := host.Setup(context.Background()); err != nil {
		t.Fatal(err)
	}
	if fake.dockerVerCalled != 1 {
		t.Fatalf("server version read %d times, want 1", fake.dockerVerCalled)
	}
	// It must ask the node's own rootless socket, not root's daemon.
	wantArgs := []string{"-H", "unix:///run/user/1002/docker.sock", "version", "--format", "{{.Server.Version}}"}
	if strings.Join(fake.dockerVerArgs, " ") != strings.Join(wantArgs, " ") {
		t.Fatalf("docker version args = %v, want %v", fake.dockerVerArgs, wantArgs)
	}
	mode, problem, version := host.Report(context.Background())
	if mode != Mode || problem != "" || version != "29.10.2" {
		t.Fatalf("Report = (%q, %q, %q), want (%q, \"\", 29.10.2)", mode, problem, version, Mode)
	}
}

func TestSetupReportsNoVersionWhenTheDaemonCannotBeRead(t *testing.T) {
	fake := newFakeHost()
	fake.dockerVerErr = errors.New("exit status 1")
	host := preparedHost(t, fake)
	// A failed version read is not fatal: setup still succeeds (setup.sh already verified
	// and failed closed on a real version mismatch), the version is just left empty.
	if err := host.Setup(context.Background()); err != nil {
		t.Fatalf("setup must not fail on a version-read error: %v", err)
	}
	if _, _, version := host.Report(context.Background()); version != "" {
		t.Fatalf("version = %q, want empty", version)
	}
}

func TestSetupFailureReportsNoVersion(t *testing.T) {
	fake := newFakeHost()
	fake.setupErr = errors.New("exit status 5")
	host := preparedHost(t, fake)
	if err := host.Setup(context.Background()); err == nil {
		t.Fatal("setup must fail")
	}
	// A node whose setup failed (e.g. a pinned version mismatch) must not report a version.
	if fake.dockerVerCalled != 0 {
		t.Fatal("a failed setup must not read the server version")
	}
	if _, _, version := host.Report(context.Background()); version != "" {
		t.Fatalf("version = %q, want empty on setup failure", version)
	}
}

func TestReportBeforeSetupIsNotReported(t *testing.T) {
	fake := newFakeHost()
	host := preparedHost(t, fake)
	before := fake.commandCount
	mode, problem, _ := host.Report(context.Background())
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
	mode, problem, _ := host.Report(context.Background())
	if mode != Mode || !strings.Contains(problem, "rootless Docker setup failed") || !strings.Contains(problem, "did not answer") {
		t.Fatalf("Report = (%q, %q)", mode, problem)
	}
	// A failed setup stays the reported problem until the agent restarts, so a later
	// good metadata check cannot hide it.
	if mode2, problem2, _ := host.Report(context.Background()); mode2 != Mode || problem2 != problem {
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
	for _, want := range wantRules {
		if !fake.rules[want] {
			t.Fatalf("rule %q not added; rules = %v", want, fake.rules)
		}
	}
	if len(fake.rules) != len(wantRules) {
		t.Fatalf("rules = %v, want only %v (no IPv6 on this VM)", fake.rules, wantRules)
	}
	if mode, problem, _ := host.Report(context.Background()); mode != Mode || problem != "" {
		t.Fatalf("healthy Report = (%q, %q)", mode, problem)
	}
	// Existing rules are not added twice.
	if fake.insertCount != len(wantRules) {
		t.Fatalf("insert count = %d, want %d", fake.insertCount, len(wantRules))
	}

	// Something flushes the chain (a reboot, a firewall reload): the next report
	// puts the rules back and stays healthy.
	fake.removeAllRules()
	if mode, problem, _ := host.Report(context.Background()); mode != Mode || problem != "" {
		t.Fatalf("Report after flush = (%q, %q)", mode, problem)
	}
	if len(fake.rules) != len(wantRules) || fake.insertCount != 2*len(wantRules) {
		t.Fatalf("rules not restored; rules = %v inserts = %d", fake.rules, fake.insertCount)
	}
}

func TestMetadataBlockCoversIPv6WhenTheVMHasIt(t *testing.T) {
	fake := newFakeHost()
	host := preparedHost(t, fake)
	host.inet6File = host.subuidFile // any existing file: the VM has IPv6
	if err := host.EnsureMetadataBlock(context.Background()); err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		"v6 OUTPUT -m owner --uid-owner 1002 -d fd20:ce::254 -j DROP",
		"v6 OUTPUT -m owner --uid-owner 165536-231071 -d fd20:ce::254 -j DROP",
	} {
		if !fake.rules[want] {
			t.Fatalf("rule %q not added; rules = %v", want, fake.rules)
		}
	}
}

// Without the subordinate range the block would miss ids the Docker user can take, so
// the node fails closed rather than blocking only the user's own id.
func TestMetadataBlockFailsClosedWithoutASubordinateRange(t *testing.T) {
	fake := newFakeHost()
	host := preparedHost(t, fake)
	if err := os.WriteFile(host.subuidFile, []byte("other:100000:65536\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := host.Setup(context.Background()); err != nil {
		t.Fatal(err)
	}
	mode, problem, _ := host.Report(context.Background())
	if mode != Mode || !strings.Contains(problem, "no subordinate uid range") {
		t.Fatalf("Report = (%q, %q), want a subordinate range problem", mode, problem)
	}
	if len(fake.rules) != 0 {
		t.Fatalf("rules added without the range: %v", fake.rules)
	}
}

// A daemon that stops answering after setup (restart limit, lost socket) is reported,
// so the node takes no work it cannot run.
func TestReportNamesADaemonThatStoppedAnswering(t *testing.T) {
	fake := newFakeHost()
	host := preparedHost(t, fake)
	if err := host.Setup(context.Background()); err != nil {
		t.Fatal(err)
	}
	if _, problem, _ := host.Report(context.Background()); problem != "" {
		t.Fatalf("healthy Report problem = %q", problem)
	}
	fake.mu.Lock()
	fake.dockerVerErr = errors.New("exit status 1")
	fake.mu.Unlock()
	mode, problem, version := host.Report(context.Background())
	if mode != Mode || !strings.Contains(problem, "not answering") {
		t.Fatalf("Report = (%q, %q), want a daemon problem", mode, problem)
	}
	if version != "29.10.2" {
		t.Fatalf("version = %q, want the version captured at setup", version)
	}
}

func TestMetadataBlockThatCannotBeAppliedFailsClosed(t *testing.T) {
	fake := newFakeHost()
	fake.failInsert = errors.New("exit status 4")
	host := preparedHost(t, fake)
	if err := host.Setup(context.Background()); err != nil {
		t.Fatal(err)
	}
	if err := host.EnsureMetadataBlock(context.Background()); err == nil || !strings.Contains(err.Error(), "add metadata block for uid 1002") {
		t.Fatalf("EnsureMetadataBlock err = %v", err)
	}
	mode, problem, _ := host.Report(context.Background())
	if mode != Mode || !strings.Contains(problem, "add metadata block") {
		t.Fatalf("Report = (%q, %q), want a metadata problem", mode, problem)
	}
	// Once the rule can be applied, the problem clears.
	fake.failInsert = nil
	if mode, problem, _ := host.Report(context.Background()); mode != Mode || problem != "" {
		t.Fatalf("Report after recovery = (%q, %q)", mode, problem)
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
	mode, problem, _ := u.Report(context.Background())
	if mode != Mode || !strings.Contains(problem, "rootless Docker unavailable") {
		t.Fatalf("Report = (%q, %q)", mode, problem)
	}
}

func TestProblemIsClippedToTheStoredLength(t *testing.T) {
	long := strings.Repeat("x", maxProblemLength*3)
	u := Unavailable{Err: errors.New(long)}
	if _, problem, _ := u.Report(context.Background()); len(problem) > maxProblemLength {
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
