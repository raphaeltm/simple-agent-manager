package machine

import (
	"cmp"
	"context"
	"errors"
	"os/exec"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeHost answers like the package tools of Ubuntu. Its texts are copied from real ones.
type fakeHost struct {
	mu     sync.Mutex
	docker string // what the running Docker says it is
	after  string // and once new packages are in place
	listed string
	policy string
	plan   string
	audit  string
	holds  string
	hangs  bool             // Docker, once new packages are in place
	fail   map[string]error // by the first word that tells the calls apart
	calls  []string
	during func(step string)
}

func ubuntuHost() *fakeHost {
	return &fakeHost{docker: "29.1.3", after: "29.10.2",
		listed: "installed bash 5.2.21-2ubuntu4\ninstalled containerd.io 2.2.0-2~ubuntu.24.04~noble\n" +
			"installed docker-ce 5:29.1.3-1~ubuntu.24.04~noble\ninstalled docker-ce-cli 5:29.1.3-1~ubuntu.24.04~noble\n" +
			"config-files docker.io 28.2.2-0ubuntu1~24.04.1\n",
		policy: "docker-ce:\n  Installed: 5:29.1.3-1~ubuntu.24.04~noble\n  Candidate: 5:29.10.2-1~ubuntu.24.04~noble\n  Version table:\n",
		plan: "Reading package lists...\nInst docker-ce-cli [5:29.1.3-1~ubuntu.24.04~noble] (5:29.10.2-1~ubuntu.24.04~noble Docker CE:noble [amd64]) []\n" +
			"Inst containerd.io [2.2.0-2~ubuntu.24.04~noble] (2.3.1-1~ubuntu.24.04~noble Docker CE:noble [amd64]) []\n" +
			"Inst docker-ce [5:29.1.3-1~ubuntu.24.04~noble] (5:29.10.2-1~ubuntu.24.04~noble Docker CE:noble [amd64])\n" +
			"Conf docker-ce-cli (5:29.10.2-1~ubuntu.24.04~noble Docker CE:noble [amd64])\n",
		fail: map[string]error{}}
}

func (f *fakeHost) tools() hostTools {
	return hostTools{system: "linux", run: f.run, wait: 50 * time.Millisecond}
}

func (f *fakeHost) run(ctx context.Context, name string, args ...string) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	step := name
	if name == "apt-get" {
		for _, word := range []string{"--version", "update", "--simulate", "--download-only", "--no-download"} {
			if slices.Contains(args, word) {
				step = word
			}
		}
	}
	f.calls = append(f.calls, strings.Join(append([]string{name}, args...), " "))
	if f.during != nil {
		f.during(step)
	}
	if err := cmp.Or(f.fail[step], ctx.Err()); err != nil {
		return "\n", err
	}
	switch step {
	case "docker":
		if f.hangs && f.docker == f.after {
			<-ctx.Done()
			return "\n", ctx.Err()
		}
		if f.docker == "" {
			return "\n", errors.New("Cannot connect to the Docker daemon")
		}
		return f.docker, nil
	case "dpkg-query":
		return f.listed, nil
	case "apt-cache":
		return f.policy, nil
	case "--simulate":
		return f.plan, nil
	case "dpkg":
		return f.audit, nil
	case "apt-mark":
		return f.holds, nil
	case "--no-download":
		f.docker = f.after
	}
	return "", nil
}

// changed are the calls that may change a package on the machine.
func (f *fakeHost) changed() (out []string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, call := range f.calls {
		if strings.HasPrefix(call, "apt-get") && strings.Contains(call, " install") && !strings.Contains(call, "--simulate") && !strings.Contains(call, "--download-only") {
			out = append(out, call)
		}
	}
	return out
}

func TestDockerIsUpdatedToWhatTheTrialRunSaid(t *testing.T) {
	host := ubuntuHost()
	result := host.tools().updateDocker(t.Context())
	if result.Status != toolUpdated || result.From != "29.1.3" || result.To != "29.10.2" {
		t.Fatalf("%+v", result)
	}
	changed := host.changed()
	if len(changed) != 1 {
		t.Fatalf("packages were installed %d times", len(changed))
	}
	for _, part := range []string{"--yes --only-upgrade --no-install-recommends --no-remove install docker-ce-cli=5:29.10.2-1~ubuntu.24.04~noble " +
		"containerd.io=2.3.1-1~ubuntu.24.04~noble docker-ce=5:29.10.2-1~ubuntu.24.04~noble",
		"APT::Get::AllowUnauthenticated=false", "Acquire::AllowInsecureRepositories=false",
		"APT::Get::force-yes=false", "APT::Get::Allow-Downgrades=false", "APT::Get::Allow-Change-Held-Packages=false"} {
		if !strings.Contains(changed[0], part) {
			t.Errorf("%q is missing in %q", part, changed[0])
		}
	}
	for _, call := range host.calls {
		if strings.Contains(call, "bash") || strings.Contains(call, "docker.io") {
			t.Errorf("it names packages it must not: %q", call)
		}
		if words := strings.Fields(call); words[0] == "apt-get" && words[1] != "--version" && !strings.Contains(call, strings.Join(aptSafety, " ")) {
			t.Errorf("the owner's settings could allow more: %q", call)
		}
	}
}

func TestAnUpdateThatIsNotOnlyDockerChangesNothing(t *testing.T) {
	const allowed = "Inst docker-ce [5:29.1.3-1] (5:29.10.2-1 Docker CE:noble [amd64])\n"
	for name, test := range map[string]struct {
		change   func(*fakeHost)
		problem  string
		packages []string
	}{
		"another package": {func(f *fakeHost) { f.plan = allowed + "Inst libc6 [2.39-0] (2.39-1 Ubuntu:24.04 [amd64])\n" }, problemOtherPackages, []string{"libc6"}},
		"a new package":   {func(f *fakeHost) { f.plan = allowed + "Inst evil (1.0 Somewhere [amd64])\n" }, problemOtherPackages, []string{"evil"}},
		"a removal":       {func(f *fakeHost) { f.plan = allowed + "Remv docker-ce-cli [5:29.1.3-1]\n" }, problemOtherPackages, []string{"docker-ce-cli"}},
		"an odd line":     {func(f *fakeHost) { f.plan = allowed + "Inst docker-ce-cli something else\n" }, problemOtherPackages, []string{"docker-ce-cli"}},
		"an odd version":  {func(f *fakeHost) { f.plan = "Inst docker-ce [5:29.1.3-1] (-oDir=/x Docker CE:noble [amd64])\n" }, problemOtherPackages, []string{"docker-ce"}},
		"held back":       {func(f *fakeHost) { f.holds = "docker-ce" }, problemHeld, []string{"docker-ce"}},
		"unfinished": {func(f *fakeHost) {
			f.audit = "The following packages are only half configured"
			f.listed = strings.Replace(f.listed, "installed docker-ce ", "half-configured docker-ce ", 1)
		}, problemUnfinished, nil},
		"many packages": {func(f *fakeHost) { f.plan = strings.Repeat("Remv libc6 [2.39]\n", 12) }, problemOtherPackages, slices.Repeat([]string{"libc6"}, 10)},
		"no trial run":  {func(f *fakeHost) { f.fail["--simulate"] = errors.New("E: broken") }, problemPackageManager, nil},
		"no download":   {func(f *fakeHost) { f.fail["--download-only"] = errors.New("E: 404") }, problemSources, nil},
		"nothing newer, and no source answers": {func(f *fakeHost) {
			f.plan, f.fail["update"] = "", errors.New("E: no network")
		}, problemSources, nil},
		"a Docker of another kind": {func(f *fakeHost) { f.docker = "27.0.0" }, problemNotUpdatable, nil},
		"two Dockers":              {func(f *fakeHost) { f.listed += "installed docker.io 29.1.3-0ubuntu1\n" }, problemNotUpdatable, nil},
		"no apt":                   {func(f *fakeHost) { f.fail["--version"] = &exec.Error{Name: "apt-get", Err: exec.ErrNotFound} }, problemNotUpdatable, nil},
		"no answer of dpkg":        {func(f *fakeHost) { f.fail["dpkg-query"] = errors.New("timeout") }, problemPackageManager, nil},
		"Docker is off":            {func(f *fakeHost) { f.docker = "" }, problemSilent, nil},
	} {
		t.Run(name, func(t *testing.T) {
			host := ubuntuHost()
			test.change(host)
			ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
			defer cancel()
			result := host.tools().updateDocker(ctx)
			if result.Status != toolFailed || result.Problem != test.problem || !slices.Equal(result.Packages, test.packages) {
				t.Errorf("%+v", result)
			}
			if changed := host.changed(); len(changed) != 0 {
				t.Errorf("it changed the machine: %q", changed)
			}
		})
	}
}

func TestAnUpdateSaysWhatStateDockerIsIn(t *testing.T) {
	host := ubuntuHost()
	host.plan = "Reading package lists...\n0 upgraded, 0 newly installed\n"
	if result := host.tools().updateDocker(t.Context()); result.Status != toolCurrent || len(host.changed()) != 0 {
		t.Errorf("nothing newer: %+v", result)
	}
	host = ubuntuHost()
	host.fail["update"] = errors.New("E: one of many sources is broken")
	if result := host.tools().updateDocker(t.Context()); result.Status != toolUpdated {
		t.Errorf("a broken source of something else: %+v", result)
	}
	if !slices.ContainsFunc(host.calls, func(call string) bool { return strings.HasSuffix(call, "APT::Update::Error-Mode=any update") }) {
		t.Error("apt would keep quiet about sources that do not answer")
	}
	host = ubuntuHost()
	host.after = ""
	if result := host.tools().updateDocker(t.Context()); result.Status != toolFailed || result.Problem != problemSilent || result.To != "" {
		t.Errorf("Docker does not come back: %+v", result)
	}
	host = ubuntuHost()
	host.fail["--no-download"] = errors.New("dpkg: error processing package docker-ce")
	if result := host.tools().updateDocker(t.Context()); result.Problem != problemPackageManager || result.To != "29.1.3" {
		t.Errorf("the package manager failed and Docker answers: %+v", result)
	}
}

// Installing has no time limit, so what comes after it needs one of its own.
func TestAnUpdateEndsWhenDockerHangs(t *testing.T) {
	host := ubuntuHost()
	host.hangs = true
	ended := make(chan toolResult, 1)
	go func() { ended <- host.tools().updateDocker(t.Context()) }()
	select {
	case result := <-ended:
		if result.Status != toolFailed || result.Problem != problemSilent {
			t.Errorf("%+v", result)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("it waits for ever")
	}
}

func TestMachinesReportTheToolsOfTheirOwner(t *testing.T) {
	distribution := ubuntuHost()
	distribution.docker = "20.10.24+dfsg1"
	distribution.listed = "installed docker.io 20.10.24+dfsg1-1+deb12u1\ninstalled runc 1.1.5\n"
	distribution.policy = "docker.io:\n  Installed: 20.10.24+dfsg1-1+deb12u1\n  Candidate: 20.10.24+dfsg1-1+deb12u1\n"
	repaired := ubuntuHost()
	repaired.docker, repaired.listed = "20.10.24+dfsg1", distribution.listed
	repaired.policy = "docker.io:\n  Installed: 20.10.24+dfsg1-1+deb12u1\n  Candidate: 20.10.24+dfsg1-1+deb12u2\n"
	snap := ubuntuHost()
	snap.docker, snap.listed = "28.4.0", "installed bash 5.2\n"
	for name, test := range map[string]struct {
		host *fakeHost
		want toolReport
	}{
		"from Docker":             {ubuntuHost(), toolReport{ID: "docker", Version: "29.1.3", Latest: "29.10.2", Source: "docker", CanUpdate: true}},
		"from the distribution":   {distribution, toolReport{ID: "docker", Version: "20.10.24", Source: "distribution", CanUpdate: true}},
		"with a repaired package": {repaired, toolReport{ID: "docker", Version: "20.10.24", Latest: "20.10.24+dfsg1-1+deb12u2", Source: "distribution", CanUpdate: true}},
		"as a snap":               {snap, toolReport{ID: "docker", Version: "28.4.0"}},
	} {
		if tools, err := test.host.tools().report(t.Context()); err != nil || !slices.Equal(tools, []toolReport{test.want}) {
			t.Errorf("%s: %+v %v", name, tools, err)
		}
	}
	// An answer that does not come must not look like a Docker that SAM cannot update.
	for _, step := range []string{"--version", "dpkg-query", "apt-cache"} {
		host := ubuntuHost()
		host.fail[step] = context.DeadlineExceeded
		if tools, err := host.tools().report(t.Context()); err == nil {
			t.Errorf("without an answer of %s: %+v", step, tools)
		}
	}
}

func TestMacsReportTheirSystemAndXcode(t *testing.T) {
	system := toolReport{ID: "macos", Version: "26.7.5", CheckStatus: "unknown", FileVault: "unknown"}
	for name, test := range map[string]struct {
		developer string
		want      []toolReport
	}{
		"with Xcode":                  {"/Applications/Xcode.app/Contents/Developer", []toolReport{system, {ID: "xcode", Version: "26.5", Selection: "xcode", CheckStatus: "unknown"}}},
		"with the command line tools": {"/Library/Developer/CommandLineTools", []toolReport{system, {ID: "xcode", Version: "unknown", Selection: "command_line_tools", CheckStatus: "unknown"}}},
		"with neither":                {"", []toolReport{system, {ID: "xcode", Version: "unknown", Selection: "unknown", CheckStatus: "unknown"}}},
	} {
		mac := hostTools{system: "darwin", run: func(_ context.Context, name string, args ...string) (string, error) {
			switch call := name + " " + strings.Join(args, " "); call {
			case "/usr/bin/sw_vers -productVersion":
				return "26.7.5", nil
			case "/usr/bin/xcode-select --print-path":
				if test.developer != "" {
					return test.developer, nil
				}
			case "/usr/bin/plutil -extract CFBundleShortVersionString raw -o - /Applications/Xcode.app/Contents/version.plist":
				return "26.5", nil
			}
			return "", errors.New("exit status 1")
		}}
		if tools, err := mac.report(t.Context()); err != nil || !slices.Equal(tools, test.want) {
			t.Errorf("%s: %+v %v", name, tools, err)
		}
	}
}

func TestProgramsOfTheOwnerRunWithoutTheServicesEnvironment(t *testing.T) {
	t.Setenv("SAM_SECRET", "x")
	t.Setenv("APT_CONFIG", "/tmp/x")
	out, err := runHostTool(t.Context(), "env")
	if err != nil || strings.Contains(out, "SAM_SECRET") || strings.Contains(out, "APT_CONFIG") || !strings.Contains(out, "NEEDRESTART_SUSPEND=1") {
		t.Errorf("%q %v", out, err)
	}
	if out, err = runHostTool(t.Context(), "sh", "-c", "echo half; echo why >&2; exit 3"); err == nil || !strings.Contains(err.Error(), "why") {
		t.Errorf("%q %v", out, err)
	}
}
