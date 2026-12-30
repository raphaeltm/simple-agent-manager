package machine

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os/exec"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"time"
)

// toolReport is what SAM hears about a program that belongs to this machine's owner and that chats
// here depend on.
type toolReport struct {
	ID      string `json:"id"`
	Version string `json:"version"`
	// Latest is a newer package version, or the published stable Xcode release (not machine eligibility).
	Latest string `json:"latest,omitempty"`
	// Source is who made the package: "docker", or the "distribution". Empty when this is not known.
	Source string `json:"source,omitempty"`
	// CanUpdate says that this program can bring it up to date (toolUpdaters).
	CanUpdate bool `json:"canUpdate"`
	// Mac-only observations. Absent means an older reporter, never a successful check.
	CheckStatus string        `json:"checkStatus,omitempty"`
	FileVault   string        `json:"fileVault,omitempty"`
	OSUpdates   *[]macOSOffer `json:"osUpdates,omitempty"`
	MinimumOS   string        `json:"minimumOS,omitempty"`
	Selection   string        `json:"selection,omitempty"`
	// Switch says whether something that SAM can switch on and off here is "on" or "off".
	Switch string `json:"switch,omitempty"`
}

// toolResult is how an update ended. Problem is one of the words below, never output of a program:
// that could hold an address with a password in it. What programs said about errors is in the machine's
// package-manager or service logs.
type toolResult struct {
	Status  string `json:"status"`
	Problem string `json:"problem,omitempty"`
	// Packages are those that Problem is about.
	Packages []string `json:"packages,omitempty"`
	From     string   `json:"fromVersion,omitempty"`
	To       string   `json:"toVersion,omitempty"`
}

const (
	dockerCEPackage           = "docker-ce"
	dockerDistributionPackage = "docker.io"
	aptGetCommand             = "apt-get"

	toolUpdated = "succeeded"
	toolCurrent = "current"
	toolFailed  = "failed"

	problemUnknownTool    = "unknown_tool"
	problemNotUpdatable   = "not_updatable"
	problemUnfinished     = "unfinished_packages"
	problemHeld           = "held"
	problemOtherPackages  = "other_packages"
	problemSources        = "sources_unreachable"
	problemPackageManager = "package_manager"
	problemSilent         = "tool_silent"
	problemInterrupted    = "interrupted"
	problemLocked         = "locked"

	// Reading package lists and downloading may be stopped at any moment. Installing may not.
	preparePackagesTimeout = 15 * time.Minute
	toolAnswerTimeout      = 2 * time.Minute
	toolAnswerInterval     = 2 * time.Second
	toolOutputWait         = 30 * time.Second
	toolPackagesReported   = 10
)

// toolUpdaters are all updates and switches that exist. SAM can only name one of them: which packages
// belong to it, where they come from and how they are installed is decided here and by the machine's
// owner.
var toolUpdaters = map[string]map[string]func(hostTools, context.Context, Layout) toolResult{
	"linux":  {"docker": func(h hostTools, ctx context.Context, _ Layout) toolResult { return h.updateDocker(ctx) }},
	"darwin": {dockerOnAction: switchMacDockerOn, dockerOffAction: switchMacDockerOff},
}

// dockerPackages are the only packages that an update of Docker may install or change.
var dockerPackages = []string{
	// from Docker
	dockerCEPackage, "docker-ce-cli", "docker-ce-rootless-extras", "containerd.io", "docker-buildx-plugin",
	"docker-compose-plugin", "docker-model-plugin",
	// from Debian and Ubuntu
	dockerDistributionPackage, "docker-cli", "docker-buildx", "docker-compose-v2", "containerd", "runc",
}

// aptSafety applies to every call: signed sources only, whatever this machine's own settings say. A
// source that its owner marked as trusted stays trusted.
var aptSafety = []string{
	"-o", "APT::Get::AllowUnauthenticated=false",
	"-o", "Acquire::AllowInsecureRepositories=false",
	"-o", "Acquire::AllowWeakRepositories=false",
	"-o", "Acquire::AllowDowngradeToInsecureRepositories=false",
	"-o", "DPkg::Lock::Timeout=300",
	// Nor may those settings allow what aptUpgrade rules out.
	"-o", "APT::Get::force-yes=false",
	"-o", "APT::Get::Allow-Downgrades=false",
	"-o", "APT::Get::Allow-Change-Held-Packages=false",
	"-o", "APT::Get::Allow-Remove-Essential=false",
	"-o", "APT::Get::AutomaticRemove=false",
	// The owner's settings files stay as they are.
	"-o", "Dpkg::Options::=--force-confdef", "-o", "Dpkg::Options::=--force-confold",
}

// hostTools asks and updates the programs of this machine's owner.
type hostTools struct {
	system string
	// run starts a program directly, without a shell. A test sets its own.
	run        func(ctx context.Context, name string, args ...string) (string, error)
	wait       time.Duration
	confirmDNF func(context.Context, []string, func(string) error) error
	mac        *macToolChecks
}

func newHostTools() hostTools {
	host := hostTools{system: runtime.GOOS, run: runHostTool, wait: toolAnswerTimeout}
	if host.system == "darwin" {
		host.mac = newMacToolChecks()
	}
	return host
}

func runHostTool(ctx context.Context, name string, args ...string) (string, error) {
	cmd := exec.CommandContext(ctx, name, args...)
	// Nothing of the service's environment, which could change what these programs do.
	cmd.Env = []string{"PATH=/usr/sbin:/usr/bin:/sbin:/bin:/usr/local/bin:/snap/bin", "HOME=/root", "LC_ALL=C",
		"DEBIAN_FRONTEND=noninteractive", "APT_LISTCHANGES_FRONTEND=none",
		// It would restart services of the owner that have nothing to do with this update.
		"NEEDRESTART_SUSPEND=1"}
	// Something that a package left running may hold on to the output for ever.
	cmd.WaitDelay = toolOutputWait
	out, err := cmd.Output()
	if err != nil && !errors.Is(err, exec.ErrWaitDelay) {
		var ended *exec.ExitError
		if errors.As(err, &ended) {
			return string(out), fmt.Errorf("%s: %w: %s", name, err, strings.TrimSpace(string(ended.Stderr)))
		}
		return string(out), fmt.Errorf("%s: %w", name, err)
	}
	return strings.TrimSpace(string(out)), nil
}

// report lists the tools of this machine. An error means that they could not be found out, which
// must not look as if they were gone.
func (h hostTools) report(ctx context.Context) ([]toolReport, error) {
	if h.system != "darwin" {
		docker, err := h.docker(ctx)
		return []toolReport{docker}, err
	}
	return h.macReport(ctx)
}

// xcode is the version of the Mac's Xcode, or empty: Apple's smaller command line tools are enough for
// some work.
func (h hostTools) xcode(ctx context.Context) string {
	if _, version, selection := readMacInstalled(ctx, h.run); selection == "xcode" {
		return version
	}
	return ""
}

func (h hostTools) dockerVersion(ctx context.Context) (string, error) {
	version, err := h.run(ctx, "docker", "version", "--format", "{{.Server.Version}}")
	if err != nil {
		return "", err // what it printed is no version
	}
	return upstreamVersion(version), nil
}

func (h hostTools) docker(ctx context.Context) (toolReport, error) {
	version, err := h.dockerVersion(ctx)
	if err != nil {
		return toolReport{}, err
	}
	tool := toolReport{ID: "docker", Version: version}
	engine, _, err := h.dockerEngine(ctx, version)
	if err != nil {
		return tool, err
	}
	if engine.name == "" {
		return h.rpmDockerReport(ctx, tool)
	}
	tool.CanUpdate = true
	tool.Source = map[string]string{dockerCEPackage: "docker", dockerDistributionPackage: "distribution"}[engine.name]
	policy, err := h.run(ctx, "apt-cache", "policy", engine.name)
	if err != nil {
		return tool, err
	}
	if match := aptCandidate.FindStringSubmatch(policy); match != nil && match[1] != engine.version && match[1] != "(none)" {
		tool.Latest = upstreamVersion(match[1])
		if tool.Latest == version { // a repaired package of the same Docker
			tool.Latest = match[1][strings.Index(match[1], ":")+1:]
		}
	}
	return tool, nil
}

type aptPackage struct{ name, version string }

// dockerEngine finds the package of the Docker that answers here, and all of its packages. There is
// none if Docker came another way, for example as a snap: then another Docker would be updated.
func (h hostTools) dockerEngine(ctx context.Context, version string) (engine aptPackage, installed []string, err error) {
	if _, err := h.run(ctx, aptGetCommand, "--version"); errors.Is(err, exec.ErrNotFound) {
		return aptPackage{}, nil, nil
	} else if err != nil {
		return aptPackage{}, nil, err
	}
	listed, err := h.run(ctx, "dpkg-query", "-W", "-f", `${db:Status-Status} ${Package} ${Version}\n`)
	if err != nil {
		return aptPackage{}, nil, err
	}
	engines := 0
	for line := range strings.Lines(listed) {
		fields := strings.Fields(line)
		// Half installed counts: installDocker then says so.
		if len(fields) != 3 || slices.Contains([]string{"not-installed", "config-files"}, fields[0]) || !slices.Contains(dockerPackages, fields[1]) {
			continue
		}
		installed = append(installed, fields[1])
		if fields[1] == dockerCEPackage || fields[1] == dockerDistributionPackage {
			engine = aptPackage{fields[1], fields[2]}
			engines++
		}
	}
	if engines != 1 || upstreamVersion(engine.version) != version {
		return aptPackage{}, nil, nil
	}
	return engine, installed, nil
}

var (
	aptCandidate = regexp.MustCompile(`(?m)^\s*Candidate: (\S+)`)
	aptInstall   = regexp.MustCompile(`^Inst \S+ (?:\[\S+\] )?\((\S+) `)
	aptRemove    = regexp.MustCompile(`^(?:Remv|Purg) (\S+)`)
	aptVersion   = regexp.MustCompile(`^[0-9A-Za-z][0-9A-Za-z.+:~-]*$`)
)

// upstreamVersion is the part of a package's version that Docker itself uses: 29.1.3 of
// 5:29.1.3-1~ubuntu.24.04~noble, and 20.10.24 of 20.10.24+dfsg1-1+deb12u1.
func upstreamVersion(version string) string {
	if _, after, found := strings.Cut(version, ":"); found {
		version = after
	}
	if end := strings.IndexAny(version, "-+~"); end >= 0 {
		version = version[:end]
	}
	return version
}

func failedUpdate(problem string, packages ...string) toolResult {
	return toolResult{Status: toolFailed, Problem: problem, Packages: packages[:min(len(packages), toolPackagesReported)]}
}

// updateDocker brings Docker to the newest version that this machine's own package sources have. It
// first asks the package manager what it would do, and does nothing if that touches anything else.
func (h hostTools) updateDocker(ctx context.Context) toolResult {
	version, err := h.dockerAnswers(ctx)
	if err != nil {
		slog.Error("machine: Docker does not answer", "error", err)
		return failedUpdate(problemSilent)
	}
	result := h.installDocker(ctx, version)
	result.From = version
	return result
}

func (h hostTools) installDocker(ctx context.Context, version string) toolResult {
	prepare, cancel := context.WithTimeout(ctx, preparePackagesTimeout)
	defer cancel()
	engine, installed, err := h.dockerEngine(prepare, version)
	if err != nil {
		slog.Error("machine: packages of Docker unknown", "error", err)
		return failedUpdate(problemPackageManager)
	}
	if engine.name == "" {
		return h.installRPMDocker(prepare, version)
	}
	if unfinished, err := h.run(prepare, "dpkg", "--audit"); err != nil || unfinished != "" {
		slog.Error("machine: this machine has packages that are not completely installed", "packages", unfinished, "error", err)
		return failedUpdate(problemUnfinished)
	}
	held, err := h.run(prepare, "apt-mark", append([]string{"showhold"}, installed...)...)
	if err != nil {
		slog.Error("machine: held packages unknown", "error", err)
		return failedUpdate(problemPackageManager)
	}
	if held != "" {
		return failedUpdate(problemHeld, strings.Fields(held)...)
	}

	// One broken source among many is common, and says nothing about the one Docker comes from. But apt
	// must not keep quiet about it: with no source at all it would find that nothing is newer.
	refreshed := retry(prepare, 3, func() error { return h.apt(prepare, "-o", "APT::Update::Error-Mode=any", "update") })
	if refreshed != nil {
		slog.Warn("machine: not all package lists refreshed", "error", refreshed)
	}
	planned, err := h.run(prepare, aptGetCommand, slices.Concat(aptSafety, []string{"--simulate"}, aptUpgrade, installed)...)
	if err != nil {
		slog.Error("machine: the package manager has no way to update Docker", "error", err)
		return failedUpdate(problemPackageManager)
	}
	wanted, others := readPlan(planned)
	if len(others) > 0 {
		slog.Error("machine: updating Docker would change other packages, so nothing was changed", "packages", others)
		return failedUpdate(problemOtherPackages, others...)
	}
	if len(wanted) == 0 {
		if refreshed != nil {
			return failedUpdate(problemSources)
		}
		return toolResult{Status: toolCurrent, To: version}
	}
	// Exactly what the plan said, also if the lists change in between.
	if err := h.apt(prepare, slices.Concat([]string{"--download-only"}, aptUpgrade, wanted)...); err != nil {
		slog.Error("machine: packages not downloaded", "error", err)
		return failedUpdate(problemSources)
	}
	if ctx.Err() != nil {
		return failedUpdate(problemInterrupted)
	}
	slog.Info("machine: updating Docker", "packages", wanted)
	// Never stopped halfway: that would leave this machine without a Docker.
	ctx = context.WithoutCancel(ctx)
	installErr := h.apt(ctx, slices.Concat([]string{"--no-download"}, aptUpgrade, wanted)...)
	now, silent := h.dockerAnswers(ctx)
	switch {
	case installErr != nil:
		slog.Error("machine: Docker not updated completely", "answers", silent == nil, "error", installErr)
		result := failedUpdate(problemPackageManager)
		if silent != nil {
			result.Problem = problemSilent
		}
		result.To = now
		return result
	case silent != nil:
		slog.Error("machine: Docker does not answer after its update", "error", silent)
		return failedUpdate(problemSilent)
	}
	slog.Info("machine: Docker updated", "from", version, "to", now)
	return toolResult{Status: toolUpdated, To: now}
}

// aptUpgrade never adds a package that is not needed, removes one, or goes back to an older version
// (apt refuses that unless it is told otherwise).
var aptUpgrade = []string{"--yes", "--only-upgrade", "--no-install-recommends", "--no-remove", "install"}

func (h hostTools) apt(ctx context.Context, args ...string) error {
	_, err := h.run(ctx, aptGetCommand, slices.Concat(aptSafety, args)...)
	return err
}

// readPlan returns what a trial run would install, as name=version, and everything in it that is not
// a package of Docker or not understood.
func readPlan(plan string) (wanted, others []string) {
	for line := range strings.Lines(plan) {
		if match := aptRemove.FindStringSubmatch(line); match != nil {
			others = append(others, match[1])
			continue
		}
		rest, install := strings.CutPrefix(line, "Inst ")
		if !install {
			continue
		}
		name, _, _ := strings.Cut(rest, " ")
		plain, _, _ := strings.Cut(name, ":") // without its processor, as in containerd.io:amd64
		match := aptInstall.FindStringSubmatch(line)
		if match == nil || !slices.Contains(dockerPackages, plain) || !aptVersion.MatchString(match[1]) {
			others = append(others, strings.TrimSpace(plain))
			continue
		}
		wanted = append(wanted, name+"="+match[1])
	}
	return wanted, others
}

// dockerAnswers waits for Docker, which may be starting. One that hangs must not keep an update open.
func (h hostTools) dockerAnswers(ctx context.Context) (version string, err error) {
	ctx, cancel := context.WithTimeout(ctx, h.wait)
	defer cancel()
	for {
		if version, err = h.dockerVersion(ctx); err == nil || ctx.Err() != nil {
			return version, err
		}
		pause(ctx, toolAnswerInterval)
	}
}
