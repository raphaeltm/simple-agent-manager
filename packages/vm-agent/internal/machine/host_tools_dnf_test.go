package machine

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"slices"
	"strings"
	"testing"
	"time"
)

type fakeDNFHost struct {
	plan, final, history, listed, docker, after string
	defaultVersion                              string
	candidate                                   string
	confirmCalls                                [][]string
	failure                                     map[string]error
	rpmAfter                                    string
	locks                                       string
}

func fedoraHost(t *testing.T) *fakeDNFHost {
	return &fakeDNFHost{
		plan:    dnfFixture(t, "dnf5-fedora43-upgrade"),
		history: "Transaction ID : 4\nEnd time       : 2026-12-28 00:18:16\nStatus         : Ok\n",
		listed:  "moby-engine 28.4.0-1.fc43\ndocker-cli 28.4.0-1.fc43\nmoby-filesystem 28.4.0-1.fc43\ncontainerd 2.1.4-4.fc43\nrunc 1.3.1-1.fc43\n",
		docker:  "28.4.0", after: "29.9.3", failure: map[string]error{},
		rpmAfter: "containerd 0:2.2.10-1.fc43 x86_64\ndocker-cli 0:29.9.3-1.fc43 x86_64\nmoby-engine 0:29.9.3-1.fc43 x86_64\nmoby-filesystem 0:29.9.3-1.fc43 noarch\nrunc 2:1.5.3-1.fc43 x86_64\n",
	}
}

func (f *fakeDNFHost) tools() hostTools {
	return hostTools{system: "linux", run: f.run, confirmDNF: f.confirm}
}

func (f *fakeDNFHost) run(_ context.Context, name string, args ...string) (string, error) {
	if err := f.failure[name]; err != nil {
		return "", err
	}
	switch name {
	case "apt-get":
		return "", exec.ErrNotFound
	case "docker":
		if f.docker == "" {
			return "", errors.New("not running")
		}
		return f.docker, nil
	case "rpm":
		if slices.Contains(args, "%{NAME} %{EPOCHNUM}:%{VERSION}-%{RELEASE} %{ARCH}\n") {
			if err := f.failure["rpm after"]; err != nil {
				return "", err
			}
			return f.rpmAfter, nil
		}
		return f.listed, nil
	case "dnf":
		if f.defaultVersion != "" {
			return f.defaultVersion, nil
		}
		return "dnf5 version 5.2.18.0", nil
	case "dnf5":
		if slices.Contains(args, "--version") {
			return "dnf5 version 5.2.18.0", nil
		}
		if slices.Contains(args, "history") {
			if err := f.failure["history"]; err != nil {
				return "", err
			}
			return f.history, nil
		}
		if slices.Contains(args, "versionlock") {
			if err := f.failure["versionlock"]; err != nil {
				return "", err
			}
			return f.locks, nil
		}
		if slices.Contains(args, "repoquery") {
			if err := f.failure["repoquery"]; err != nil {
				return "", err
			}
			if f.candidate != "" {
				return f.candidate, nil
			}
			return "29.9.3-1.fc43", nil
		}
	}
	return "", errors.New("unexpected command")
}

func (f *fakeDNFHost) confirm(_ context.Context, args []string, check func(string) error) error {
	f.confirmCalls = append(f.confirmCalls, slices.Clone(args))
	plan := f.plan
	if len(f.confirmCalls) == 2 && f.final != "" {
		plan = f.final
	}
	if err := check(plan); err != nil {
		return err
	}
	step := "download"
	if slices.Contains(args, "--cacheonly") {
		step = "install"
	}
	if err := f.failure[step]; err != nil {
		return err
	}
	if step == "install" {
		f.docker = f.after
	}
	return nil
}

func TestDNFUpdateUsesOnlyCompiledNames(t *testing.T) {
	f := fedoraHost(t)
	result := f.tools().updateDocker(t.Context())
	if result.Status != toolUpdated || result.From != "28.4.0" || result.To != "29.9.3" {
		t.Fatalf("%+v", result)
	}
	if len(f.confirmCalls) != 2 {
		t.Fatalf("%v", f.confirmCalls)
	}
	for i, call := range f.confirmCalls {
		mode := "--downloadonly"
		if i == 1 {
			mode = "--cacheonly"
		}
		options := []string{"--refresh", "--setopt=*.skip_if_unavailable=False", "upgrade", mode}
		if i == 1 {
			options = []string{mode, "upgrade"}
		}
		safety := []string{"--setopt=color=never", "--setopt=assumeyes=False", "--setopt=assumeno=False", "--setopt=defaultyes=False", "--setopt=install_weak_deps=False", "--setopt=allow_downgrade=False"}
		want := slices.Concat(safety, options, []string{"containerd", "docker-cli", "moby-engine", "moby-filesystem", "runc"})
		if !slices.Equal(call, want) {
			t.Fatalf("unexpected command %v", call)
		}
	}
}

func TestDNFUpdateRefusalsChangeNothing(t *testing.T) {
	for name, tc := range map[string]struct {
		change  func(*fakeDNFHost)
		problem string
	}{
		"outside packages":                 {func(f *fakeDNFHost) { f.plan = dnfFixture(t, "dnf5-fedora43-other-packages") }, problemOtherPackages},
		"unfinished":                       {func(f *fakeDNFHost) { f.history = "Status : Started\nEnd time :\n" }, problemUnfinished},
		"failed prior transaction":         {func(f *fakeDNFHost) { f.history = "Status : Error\nEnd time : today\n" }, problemUnfinished},
		"unreadable history":               {func(f *fakeDNFHost) { f.history = "unexpected output" }, problemUnfinished},
		"history command fails":            {func(f *fakeDNFHost) { f.failure["history"] = errors.New("failed") }, problemUnfinished},
		"dnf4 only":                        {func(f *fakeDNFHost) { f.failure["dnf5"] = exec.ErrNotFound }, problemNotUpdatable},
		"dnf4 default with dnf5 installed": {func(f *fakeDNFHost) { f.defaultVersion = "4.22.0" }, problemNotUpdatable},
		"mismatched Docker":                {func(f *fakeDNFHost) { f.docker = "27.0.0" }, problemNotUpdatable},
		"two engines":                      {func(f *fakeDNFHost) { f.listed += "docker-ce 28.4.0-1.fc43\n" }, problemNotUpdatable},
		"no inventory":                     {func(f *fakeDNFHost) { f.failure["rpm"] = errors.New("failed") }, problemPackageManager},
		"no Docker":                        {func(f *fakeDNFHost) { f.docker = "" }, problemSilent},
		"unknown plan":                     {func(f *fakeDNFHost) { f.plan = "unrecognized format" }, problemPackageManager},
		"download failed":                  {func(f *fakeDNFHost) { f.failure["download"] = errors.New("unreachable") }, problemSources},
		"version changed after download":   {func(f *fakeDNFHost) { f.final = strings.ReplaceAll(f.plan, "29.9.3", "29.10.2") }, problemPackageManager},
		"repo changed after download":      {func(f *fakeDNFHost) { f.final = strings.ReplaceAll(f.plan, "updates", "another-source") }, problemPackageManager},
		"new dependency after download":    {func(f *fakeDNFHost) { f.final = dnfFixture(t, "dnf5-fedora43-other-packages") }, problemOtherPackages},
		"empty install after download":     {func(f *fakeDNFHost) { f.final = "Nothing to do.\n" }, problemPackageManager},
		"new allowed package after download": {func(f *fakeDNFHost) {
			f.final = strings.Replace(f.plan, "Transaction Summary:", "Installing dependencies:\n docker-buildx x86_64 0.39.1-1.fc43 updates 69.0 MiB\n\nTransaction Summary:\n Installing: 1 package", 1)
		}, problemPackageManager},
		"installation fails": {func(f *fakeDNFHost) { f.failure["install"] = errors.New("RPM failure") }, problemPackageManager},
	} {
		t.Run(name, func(t *testing.T) {
			f := fedoraHost(t)
			tc.change(f)
			result := f.tools().updateDocker(t.Context())
			if result.Status != toolFailed || result.Problem != tc.problem {
				t.Fatalf("%+v", result)
			}
			if f.docker == f.after {
				t.Fatal("changed packages after refusal")
			}
		})
	}
}

func TestDNFForbiddenActionsReportTheirPackages(t *testing.T) {
	for _, action := range []string{"Removing", "Downgrading", "Reinstalling"} {
		for _, name := range []string{"bash", "docker-ce"} {
			t.Run(action+"/"+name, func(t *testing.T) {
				f := fedoraHost(t)
				f.plan = "Package Arch Version Repository Size\n" + action + ":\n " + name + " x86_64 29.9.3-1.fc43 updates 1.0 MiB\n\nTransaction Summary:\n " + action + ": 1 package\n"
				result := f.tools().updateDocker(t.Context())
				if result.Problem != problemOtherPackages || !slices.Equal(result.Packages, []string{name}) {
					t.Fatalf("%+v", result)
				}
				if len(f.confirmCalls) != 1 || f.docker != "28.4.0" {
					t.Fatal("continued after refusal")
				}
			})
		}
	}
}

func TestDNFReportsPackageSourceAndLatest(t *testing.T) {
	for _, engine := range []string{"moby-engine", "docker-ce"} {
		f := fedoraHost(t)
		f.listed = strings.ReplaceAll(f.listed, "moby-engine", engine)
		reports, err := f.tools().report(t.Context())
		source := "distribution"
		if engine == "docker-ce" {
			source = "docker"
		}
		if err != nil || len(reports) != 1 || reports[0] != (toolReport{ID: "docker", Version: "28.4.0", Latest: "29.9.3", Source: source, CanUpdate: true}) {
			t.Fatalf("%+v %v", reports, err)
		}
	}
}

func TestDNFQueryFailuresPreserveThePreviousReport(t *testing.T) {
	for _, command := range []string{"apt-get", "dnf", "dnf5", "rpm", "repoquery"} {
		t.Run(command, func(t *testing.T) {
			f := fedoraHost(t)
			f.failure[command] = errors.New("query failed")
			if _, err := f.tools().report(t.Context()); err == nil {
				t.Fatal("query failure was reported as unsupported Docker")
			}
		})
	}
}

func TestDNFReportsFixesWithTheSameUpstreamVersion(t *testing.T) {
	f := fedoraHost(t)
	f.candidate = "28.4.0-2.fc43"
	tools, err := f.tools().report(t.Context())
	if err != nil || len(tools) != 1 || tools[0].Latest != "28.4.0-2.fc43" {
		t.Fatalf("%+v %v", tools, err)
	}
}

func TestDNFCurrentOrUnavailableAfterInstall(t *testing.T) {
	f := fedoraHost(t)
	f.plan = "Nothing to do.\n"
	if got := f.tools().updateDocker(t.Context()); got.Status != toolCurrent || len(f.confirmCalls) != 1 {
		t.Fatalf("%+v", got)
	}
	f = fedoraHost(t)
	f.after = ""
	if got := f.tools().updateDocker(t.Context()); got.Problem != problemSilent {
		t.Fatalf("%+v", got)
	}
}

func TestDNFPostInstallHealthHasAnIndependentDeadline(t *testing.T) {
	f := fedoraHost(t)
	h := f.tools()
	checked := false
	h.run = func(ctx context.Context, name string, args ...string) (string, error) {
		if name == "docker" && len(f.confirmCalls) == 2 {
			checked = true
			if _, bounded := ctx.Deadline(); !bounded {
				t.Error("Docker health command has no timeout")
			}
		}
		return f.run(ctx, name, args...)
	}
	if got := h.updateDocker(t.Context()); got.Status != toolUpdated || !checked {
		t.Fatalf("%+v checked=%v", got, checked)
	}
}

func TestDNFPreparationKeepsOneDeadline(t *testing.T) {
	f := fedoraHost(t)
	h := f.tools()
	var first time.Time
	checked := 0
	check := func(ctx context.Context) {
		t.Helper()
		deadline, bounded := ctx.Deadline()
		if !bounded {
			t.Fatal("package preparation command has no timeout")
		}
		if first.IsZero() {
			first = deadline
		} else if !deadline.Equal(first) {
			t.Fatal("switching package managers reset the preparation deadline")
		}
		checked++
	}
	h.run = func(ctx context.Context, name string, args ...string) (string, error) {
		if name != "docker" && !(name == "rpm" && len(f.confirmCalls) == 2) {
			check(ctx)
		}
		return f.run(ctx, name, args...)
	}
	h.confirmDNF = func(ctx context.Context, args []string, validate func(string) error) error {
		check(ctx)
		return f.confirm(ctx, args, validate)
	}
	if got := h.updateDocker(t.Context()); got.Status != toolUpdated || checked != 8 {
		t.Fatalf("%+v checked=%d", got, checked)
	}
}

func TestDNFFailedInstallReportsDockerNotAnswering(t *testing.T) {
	f := fedoraHost(t)
	f.failure["install"] = errors.New("RPM failure")
	h := f.tools()
	h.confirmDNF = func(ctx context.Context, args []string, check func(string) error) error {
		err := f.confirm(ctx, args, check)
		if slices.Contains(args, "--cacheonly") {
			f.docker = ""
		}
		return err
	}
	if got := h.updateDocker(t.Context()); got.Status != toolFailed || got.Problem != problemSilent {
		t.Fatalf("%+v", got)
	}
}

func dnfFixture(t *testing.T, name string) string {
	t.Helper()
	data, err := os.ReadFile("testdata/" + name + ".txt")
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func TestDNFRealUpgradePlan(t *testing.T) {
	plan, others, err := readDNFPlan(dnfFixture(t, "dnf5-fedora43-upgrade"))
	if err != nil || len(others) != 0 || len(plan) != 10 {
		t.Fatalf("%+v %v %v", plan, others, err)
	}
}

func TestDNFRealFedora45DockerCEPlan(t *testing.T) {
	plan, others, err := readDNFPlan(dnfFixture(t, "dnf5-fedora45-docker-ce-upgrade"))
	if err != nil || len(others) != 0 || len(plan) != 4 || plan[0].version != "3:29.10.2-1.fc45" || plan[2].name != "docker-ce-cli" {
		t.Fatalf("%+v %v %v", plan, others, err)
	}
}

func TestDNFRefusesRealOtherDependencies(t *testing.T) {
	_, others, err := readDNFPlan(dnfFixture(t, "dnf5-fedora43-other-packages"))
	if err != nil || !slices.Equal(others, []string{"jansson", "libedit", "libnftnl", "libpathrs", "nftables", "nftables-services"}) {
		t.Fatalf("%v %v", others, err)
	}
}

func TestDNFPlanRefusals(t *testing.T) {
	original := dnfFixture(t, "dnf5-fedora43-upgrade")
	for name, plan := range map[string]string{
		"downgrade":             strings.ReplaceAll(original, "Upgrading:", "Downgrading:"),
		"remove":                strings.ReplaceAll(original, "Upgrading:", "Removing:"),
		"reinstall":             strings.ReplaceAll(original, "Upgrading:", "Reinstalling:"),
		"unknown action":        strings.ReplaceAll(original, "Upgrading:", "Unexpected:"),
		"unknown row":           strings.Replace(original, "Transaction Summary:", " unknown data\nTransaction Summary:", 1),
		"missing summary":       strings.Split(original, "Transaction Summary:")[0],
		"missing header":        strings.Replace(original, "Package", "Unexpected", 1),
		"wrong count":           strings.Replace(original, "5 packages", "6 packages", 1),
		"different replacement": strings.Replace(original, "replacing moby-engine", "replacing bash", 1),
		"option as version":     strings.Replace(original, "29.9.3-1.fc43", "--nogpgcheck", 1),
	} {
		t.Run(name, func(t *testing.T) {
			_, others, err := readDNFPlan(plan)
			if err == nil && len(others) == 0 {
				t.Fatal("unsafe plan accepted")
			}
		})
	}
}
