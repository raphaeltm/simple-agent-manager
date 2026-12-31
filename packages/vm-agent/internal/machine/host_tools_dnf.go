package machine

import (
	"context"
	"errors"
	"log/slog"
	"os/exec"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

// Package names are a compiled security boundary, never supplied by SAM or a repository.
// Fedora names: https://packages.fedoraproject.org/pkgs/moby-engine/.
var dockerRPMPackages = []string{
	dockerCEPackage, "docker-ce-cli", "docker-ce-rootless-extras", "containerd.io",
	"docker-buildx-plugin", "docker-compose-plugin", "docker-model-plugin",
	"moby-engine", "docker-cli", "moby-filesystem", "moby-engine-rootless-extras",
	"containerd", "runc", "docker-buildx", "docker-compose",
}

type rpmPackage struct{ name, version string }

// Inventory must identify exactly one engine matching the Docker that actually answers.
func (h hostTools) rpmDockerEngine(ctx context.Context, version string) (rpmPackage, []string, error) {
	// Dnf4 and dnf5 have separate versionlock configurations. An optional dnf5 binary
	// on a default-dnf4 machine is not permission to bypass its owner's dnf4 locks.
	defaultManager, err := h.run(ctx, "dnf", "--version")
	if errors.Is(err, exec.ErrNotFound) || (err == nil && !strings.HasPrefix(defaultManager, "dnf5 version 5.")) {
		return rpmPackage{}, nil, nil
	}
	if err != nil {
		return rpmPackage{}, nil, err
	}
	answer, err := h.run(ctx, "dnf5", "--version")
	if errors.Is(err, exec.ErrNotFound) || (err == nil && !strings.HasPrefix(answer, "dnf5 version 5.")) {
		return rpmPackage{}, nil, nil
	}
	if err != nil {
		return rpmPackage{}, nil, err
	}
	listed, err := h.run(ctx, "rpm", "-qa", "--qf", "%{NAME} %{VERSION}-%{RELEASE}\n")
	if err != nil {
		return rpmPackage{}, nil, err
	}
	var engine rpmPackage
	var installed []string
	engines := 0
	for line := range strings.Lines(listed) {
		fields := strings.Fields(line)
		if len(fields) != 2 || !slices.Contains(dockerRPMPackages, fields[0]) {
			continue
		}
		installed = append(installed, fields[0])
		if fields[0] == dockerCEPackage || fields[0] == "moby-engine" {
			engine = rpmPackage{fields[0], fields[1]}
			engines++
		}
	}
	if engines != 1 || upstreamVersion(engine.version) != version {
		return rpmPackage{}, nil, nil
	}
	slices.Sort(installed)
	return engine, slices.Compact(installed), nil
}

func (h hostTools) rpmDockerReport(ctx context.Context, tool toolReport) (toolReport, error) {
	engine, _, err := h.rpmDockerEngine(ctx, tool.Version)
	if err != nil || engine.name == "" {
		return tool, err
	}
	tool.CanUpdate = true
	tool.Source = "distribution"
	if engine.name == dockerCEPackage {
		tool.Source = "docker"
	}
	answer, err := h.run(ctx, "dnf5", "repoquery", "--upgrades", "--latest-limit=1", "--queryformat", "%{version}-%{release}\n", engine.name)
	if err != nil {
		return tool, err
	}
	fields := strings.Fields(answer)
	slices.Sort(fields)
	fields = slices.Compact(fields)
	if len(fields) == 1 && rpmVersion.MatchString(fields[0]) {
		tool.Latest = upstreamVersion(fields[0])
		if tool.Latest == tool.Version {
			tool.Latest = fields[0]
		}
	}
	return tool, nil
}

// No signature, repository, exclude or versionlock settings are overridden. An explicit false
// prevents a machine's allow_downgrade setting from authorizing a downgrade of dependencies.
var dnfSafety = []string{"--setopt=color=never", "--setopt=assumeyes=False", "--setopt=assumeno=False",
	"--setopt=defaultyes=False", "--setopt=install_weak_deps=False", "--setopt=allow_downgrade=False"}

type dnfRefusal struct{ result toolResult }

func (e dnfRefusal) Error() string { return e.result.Problem }

func (h hostTools) installRPMDocker(ctx context.Context, version string) toolResult {
	prepare, cancel := context.WithTimeout(ctx, preparePackagesTimeout)
	defer cancel()
	_, installed, err := h.rpmDockerEngine(prepare, version)
	if err != nil {
		return failedUpdate(problemPackageManager)
	}
	if len(installed) == 0 {
		return failedUpdate(problemNotUpdatable)
	}
	// Older supported dnf5 versions have no history --json. Require the exact successful status
	// and an end time; an unreadable history or an interrupted/failed transaction fails closed.
	history, err := h.run(prepare, "dnf5", "history", "info")
	if err != nil || !dnfHistoryComplete(history) {
		return failedUpdate(problemUnfinished)
	}
	locks, err := h.run(prepare, "dnf5", "versionlock", "list")
	if err != nil {
		return dnfFailure(err, problemPackageManager, "versionlock")
	}
	held, err := dnfLockedPackages(locks, installed)
	if err != nil {
		return dnfFailure(err, problemPackageManager, "versionlock")
	}
	if len(held) > 0 {
		return failedUpdate(problemHeld, held...)
	}
	confirm := h.confirmDNF
	if confirm == nil {
		confirm = runConfirmedDNF
	}
	var expected []dnfChange
	check := func(text string) error {
		plan, others, err := readDNFPlan(text)
		if len(others) > 0 {
			return dnfRefusal{failedUpdate(problemOtherPackages, others...)}
		}
		if err != nil {
			return dnfRefusal{failedUpdate(problemPackageManager)}
		}
		if expected != nil && !slices.Equal(expected, plan) {
			return dnfRefusal{failedUpdate(problemPackageManager)}
		}
		expected = plan
		return nil
	}
	// The native confirmation is the trial: no package has changed or downloaded yet. Only
	// after the entire resolved plan passes the guard does the process receive a fixed 'y'.
	args := slices.Concat(dnfSafety, []string{"--refresh", "--setopt=*.skip_if_unavailable=False", "upgrade", "--downloadonly"}, installed)
	if err := confirm(prepare, args, check); err != nil {
		return dnfFailure(err, problemSources, "download")
	}
	if len(expected) == 0 {
		return toolResult{Status: toolCurrent, To: version}
	}
	// Re-resolve from cache with the owner's current locks/excludes. Reject ANY difference
	// (including a new allowed Docker dependency) before the install process is confirmed.
	args = slices.Concat(dnfSafety, []string{"--cacheonly", "upgrade"}, installed)
	installErr := confirm(prepare, args, check)
	if installErr == nil {
		installErr = h.verifyRPMDocker(ctx, expected)
	}
	return h.finishRPMDocker(ctx, installErr)
}

func (h hostTools) finishRPMDocker(ctx context.Context, installErr error) toolResult {
	now, silent := h.dockerAnswers(context.WithoutCancel(ctx))
	if installErr != nil {
		result := dnfFailure(installErr, problemPackageManager, "install")
		var refused dnfRefusal
		if silent != nil && !errors.As(installErr, &refused) {
			result.Problem = problemSilent
		}
		result.To = now
		return result
	}
	if silent != nil {
		return failedUpdate(problemSilent)
	}
	return toolResult{Status: toolUpdated, To: now}
}

func dnfFailure(err error, fallback, phase string) toolResult {
	result := failedUpdate(fallback)
	reason := "confirmation_protocol"
	var refusal dnfRefusal
	if errors.As(err, &refusal) {
		result, reason = refusal.result, "transaction_guard"
	} else if errors.Is(err, errDNFInstalledPlan) {
		reason = "installed_rpm_mismatch"
	} else if errors.Is(err, errDNFVersionlocks) {
		reason = "versionlock_format"
	} else if errors.Is(err, context.DeadlineExceeded) {
		reason = "deadline"
	} else if errors.Is(err, context.Canceled) {
		reason = "cancelled"
	} else {
		var exit *exec.ExitError
		if errors.As(err, &exit) {
			reason = "process_exit"
		}
	}
	// runHostTool errors may include native stderr and credential-bearing repository URLs.
	// Only fixed phase/reason/result words enter the journal; neither errors nor output do.
	slog.Warn("machine: Docker package operation failed", "phase", phase, "reason", reason, "problem", result.Problem)
	return result
}

func dnfHistoryComplete(text string) bool {
	status, ended := 0, 0
	for line := range strings.Lines(text) {
		key, value, found := strings.Cut(line, ":")
		if !found {
			continue
		}
		switch strings.TrimSpace(key) {
		case "Status":
			if strings.TrimSpace(value) != "Ok" {
				return false
			}
			status++
		case "End time":
			if strings.TrimSpace(value) == "" {
				return false
			}
			ended++
		}
	}
	return status == 1 && ended == 1
}

// Each entry includes the action, full version, architecture and source. No value from this
// structure is ever used in a command. It is only compared with the install's resolved plan.
type dnfChange struct{ action, name, arch, version, repo string }

var (
	rpmVersion     = regexp.MustCompile(`^[0-9A-Za-z][0-9A-Za-z.+:~^_-]*$`)
	dnfHeader      = regexp.MustCompile(`^Package\s+Arch\s+Version\s+Repository\s+Size$`)
	dnfRow         = regexp.MustCompile(`^ (\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+[0-9.]+\s+(?:B|KiB|MiB|GiB)$`)
	dnfReplacement = regexp.MustCompile(`^   replacing (\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+[0-9.]+\s+(?:B|KiB|MiB|GiB)$`)
	dnfCount       = regexp.MustCompile(`^ (Installing|Upgrading|Replacing|Removing|Downgrading|Reinstalling):\s+([0-9]+) packages?$`)
)

type dnfPlanReader struct {
	plan                    []dnfChange
	others                  []string
	table, summary, current bool
	action                  string
	counts, reported        map[string]int
	previous                dnfChange
}

var errDNFPlan = errors.New("unrecognized dnf transaction")

func readDNFPlan(text string) ([]dnfChange, []string, error) {
	p := dnfPlanReader{counts: map[string]int{}, reported: map[string]int{}}
	for line := range strings.Lines(text) {
		if err := p.readLine(strings.TrimSuffix(line, "\n")); err != nil {
			return nil, p.others, err
		}
	}
	if p.current && !p.table {
		return []dnfChange{}, nil, nil
	}
	if p.current || !p.table || !p.summary || len(p.plan) == 0 || len(p.counts) != len(p.reported) {
		return nil, p.others, errDNFPlan
	}
	for action, count := range p.counts {
		if p.reported[action] != count {
			return nil, p.others, errDNFPlan
		}
	}
	return p.plan, p.others, nil
}

func (p *dnfPlanReader) readLine(line string) error {
	if line == "" {
		return nil
	}
	if !p.table {
		if line == "Nothing to do." {
			p.current = true
		}
		if dnfHeader.MatchString(line) {
			p.table = true
		}
		return nil
	}
	if line == "Transaction Summary:" {
		if p.summary {
			return errDNFPlan
		}
		p.summary = true
		return nil
	}
	if p.summary {
		return p.readSummary(line)
	}
	if action := dnfAction(line); action != "" {
		p.action = action
		return nil
	}
	return p.readPackage(line)
}

func dnfAction(line string) string {
	switch line {
	case "Upgrading:":
		return "Upgrading"
	case "Installing:", "Installing dependencies:":
		return "Installing"
	case "Removing:", "Removing dependent packages:", "Removing unused dependencies:":
		return "Removing"
	case "Downgrading:":
		return "Downgrading"
	case "Reinstalling:":
		return "Reinstalling"
	}
	return ""
}

func (p *dnfPlanReader) readSummary(line string) error {
	if m := dnfCount.FindStringSubmatch(line); m != nil {
		if _, exists := p.reported[m[1]]; exists {
			return errDNFPlan
		}
		p.reported[m[1]], _ = strconv.Atoi(m[2])
		return nil
	}
	// dnf emits these informational messages between its table and confirmation.
	if strings.HasPrefix(line, "Total size of inbound packages is ") || strings.HasPrefix(line, "After this operation, ") || line == "The operation will only download packages for the transaction." {
		return nil
	}
	return errDNFPlan
}

func (p *dnfPlanReader) readPackage(line string) error {
	if m := dnfReplacement.FindStringSubmatch(line); m != nil {
		previous := p.previous
		if (previous.action != "Upgrading" && previous.action != "Downgrading" && previous.action != "Reinstalling") || previous.name != m[1] || previous.arch != m[2] || !rpmVersion.MatchString(m[3]) {
			return errDNFPlan
		}
		p.plan = append(p.plan, dnfChange{"Replacing", m[1], m[2], m[3], m[4]})
		p.counts["Replacing"]++
		p.previous = dnfChange{}
		return nil
	}
	m := dnfRow.FindStringSubmatch(line)
	action := p.action
	if m == nil || action == "" || !rpmVersion.MatchString(m[3]) {
		return errDNFPlan
	}
	if !slices.Contains(dockerRPMPackages, m[1]) || action == "Removing" || action == "Downgrading" || action == "Reinstalling" {
		p.others = append(p.others, safeRPMPackageName(m[1]))
	}
	p.previous = dnfChange{action, m[1], m[2], m[3], m[4]}
	p.plan = append(p.plan, p.previous)
	p.counts[action]++
	return nil
}

var rpmName = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9+._-]*$`)

var dnfExcluded = regexp.MustCompile(`(?m)^Argument '([a-zA-Z0-9+._-]+)' matches only excluded packages\.$`)

func dnfExcludedPackages(text string) []string {
	var names []string
	for _, match := range dnfExcluded.FindAllStringSubmatch(text, -1) {
		if slices.Contains(dockerRPMPackages, match[1]) {
			names = append(names, match[1])
		}
	}
	return names
}

func safeRPMPackageName(name string) string {
	if !rpmName.MatchString(name) {
		return "unknown"
	}
	return name
}
