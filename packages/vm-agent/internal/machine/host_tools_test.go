package machine

import (
	"context"
	"errors"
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
	fail   map[string]error // by the first word that tells the calls apart
	calls  []string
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
	return hostTools{system: "linux", run: f.run, wait: 0}
}

func (f *fakeHost) run(_ context.Context, name string, args ...string) (string, error) {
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
	if err := f.fail[step]; err != nil {
		return "", err
	}
	switch step {
	case "docker":
		if f.docker == "" {
			return "", errors.New("Cannot connect to the Docker daemon")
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
		"APT::Get::AllowUnauthenticated=false", "Acquire::AllowInsecureRepositories=false"} {
		if !strings.Contains(changed[0], part) {
			t.Errorf("%q is missing in %q", part, changed[0])
		}
	}
	if strings.Contains(changed[0], "bash") || strings.Contains(changed[0], "docker.io") {
		t.Errorf("it names packages it must not: %q", changed[0])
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
		"unfinished":      {func(f *fakeHost) { f.audit = "The following packages are only half configured" }, problemUnfinished, nil},
		"no trial run":    {func(f *fakeHost) { f.fail["--simulate"] = errors.New("E: broken") }, problemPackageManager, nil},
		"no download":     {func(f *fakeHost) { f.fail["--download-only"] = errors.New("E: 404") }, problemSources, nil},
		"nothing newer, and no source answers": {func(f *fakeHost) {
			f.plan, f.fail["update"] = "", errors.New("E: no network")
		}, problemSources, nil},
		"a Docker of another kind": {func(f *fakeHost) { f.docker = "27.0.0" }, problemNotUpdatable, nil},
		"two Dockers":              {func(f *fakeHost) { f.listed += "installed docker.io 29.1.3-0ubuntu1\n" }, problemNotUpdatable, nil},
		"no apt":                   {func(f *fakeHost) { f.fail["--version"] = errors.New("not found") }, problemNotUpdatable, nil},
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
	host = ubuntuHost()
	host.after = ""
	if result := host.tools().updateDocker(t.Context()); result.Status != toolFailed || result.Problem != problemSilent {
		t.Errorf("Docker does not come back: %+v", result)
	}
	host = ubuntuHost()
	host.fail["--no-download"] = errors.New("dpkg: error processing package docker-ce")
	if result := host.tools().updateDocker(t.Context()); result.Problem != problemPackageManager || result.To != "29.1.3" {
		t.Errorf("the package manager failed and Docker answers: %+v", result)
	}
}

func TestMachinesReportTheToolsOfTheirOwner(t *testing.T) {
	distribution := ubuntuHost()
	distribution.docker = "20.10.24+dfsg1"
	distribution.listed = "installed docker.io 20.10.24+dfsg1-1+deb12u1\ninstalled runc 1.1.5\n"
	distribution.policy = "docker.io:\n  Installed: 20.10.24+dfsg1-1+deb12u1\n  Candidate: 20.10.24+dfsg1-1+deb12u1\n"
	snap := ubuntuHost()
	snap.docker, snap.listed = "28.4.0", "installed bash 5.2\n"
	for name, test := range map[string]struct {
		host *fakeHost
		want toolReport
	}{
		"from Docker":           {ubuntuHost(), toolReport{ID: "docker", Version: "29.1.3", Latest: "29.10.2", Source: "docker", CanUpdate: true}},
		"from the distribution": {distribution, toolReport{ID: "docker", Version: "20.10.24", Source: "distribution", CanUpdate: true}},
		"as a snap":             {snap, toolReport{ID: "docker", Version: "28.4.0"}},
	} {
		if tools, err := test.host.tools().report(t.Context()); err != nil || !slices.Equal(tools, []toolReport{test.want}) {
			t.Errorf("%s: %+v %v", name, tools, err)
		}
	}
	mac := hostTools{system: "darwin", run: func(_ context.Context, name string, _ ...string) (string, error) {
		if name == "/usr/bin/sw_vers" {
			return "26.7.5", nil
		}
		return "Xcode 26.5\nBuild version 17F42", nil
	}}
	want := []toolReport{{ID: "macos", Version: "26.7.5"}, {ID: "xcode", Version: "26.5"}}
	if tools, err := mac.report(t.Context()); err != nil || !slices.Equal(tools, want) {
		t.Errorf("a Mac: %+v %v", tools, err)
	}
}
