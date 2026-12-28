package machine

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

// Package names are a compiled security boundary, never supplied by SAM or a repository.
// Fedora names: https://packages.fedoraproject.org/pkgs/moby-engine/.
var dockerRPMPackages = []string{
	"docker-ce", "docker-ce-cli", "docker-ce-rootless-extras", "containerd.io",
	"docker-buildx-plugin", "docker-compose-plugin", "docker-model-plugin",
	"moby-engine", "docker-cli", "moby-filesystem", "moby-engine-rootless-extras",
	"containerd", "runc", "docker-buildx", "docker-compose",
}

type rpmPackage struct{ name, version string }

// Inventory must identify exactly one engine matching the Docker that actually answers.
func (h hostTools) rpmDockerEngine(ctx context.Context, version string) (rpmPackage, []string) {
	// Dnf4 and dnf5 have separate versionlock configurations. An optional dnf5 binary
	// on a default-dnf4 machine is not permission to bypass its owner's dnf4 locks.
	defaultManager, err := h.run(ctx, "dnf", "--version")
	if err != nil || !strings.HasPrefix(defaultManager, "dnf5 version 5.") {
		return rpmPackage{}, nil
	}
	answer, err := h.run(ctx, "dnf5", "--version")
	if err != nil || !strings.HasPrefix(answer, "dnf5 version 5.") {
		return rpmPackage{}, nil
	}
	listed, err := h.run(ctx, "rpm", "-qa", "--qf", "%{NAME} %{VERSION}-%{RELEASE}\n")
	if err != nil {
		return rpmPackage{}, nil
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
		if fields[0] == "docker-ce" || fields[0] == "moby-engine" {
			engine = rpmPackage{fields[0], fields[1]}
			engines++
		}
	}
	if engines != 1 || upstreamVersion(engine.version) != version {
		return rpmPackage{}, nil
	}
	slices.Sort(installed)
	return engine, slices.Compact(installed)
}

func (h hostTools) rpmDockerReport(ctx context.Context, tool toolReport) toolReport {
	engine, _ := h.rpmDockerEngine(ctx, tool.Version)
	if engine.name == "" {
		return tool
	}
	tool.CanUpdate = true
	tool.Source = "distribution"
	if engine.name == "docker-ce" {
		tool.Source = "docker"
	}
	answer, err := h.run(ctx, "dnf5", "repoquery", "--upgrades", "--latest-limit=1", "--queryformat", "%{version}", engine.name)
	if err == nil {
		fields := strings.Fields(answer)
		slices.Sort(fields)
		fields = slices.Compact(fields)
		if len(fields) == 1 && rpmVersion.MatchString(fields[0]) {
			tool.Latest = upstreamVersion(fields[0])
		}
	}
	return tool
}

// No signature, repository, exclude or versionlock settings are overridden. An explicit false
// prevents a machine's allow_downgrade setting from authorizing a downgrade of dependencies.
var dnfSafety = []string{"--setopt=color=never", "--setopt=assumeyes=False", "--setopt=assumeno=False",
	"--setopt=defaultyes=False", "--setopt=install_weak_deps=False", "--setopt=allow_downgrade=False"}

type dnfRefusal struct{ result toolResult }

func (e dnfRefusal) Error() string { return e.result.Problem }

func (h hostTools) installRPMDocker(ctx context.Context, version string) toolResult {
	_, installed := h.rpmDockerEngine(ctx, version)
	if len(installed) == 0 {
		return failedUpdate(problemNotUpdatable)
	}
	// Older supported dnf5 versions have no history --json. Require the exact successful status
	// and an end time; an unreadable history or an interrupted/failed transaction fails closed.
	history, err := h.run(ctx, "dnf5", "history", "info")
	if err != nil || !dnfHistoryComplete(history) {
		return failedUpdate(problemUnfinished)
	}
	prepare, cancel := context.WithTimeout(ctx, preparePackagesTimeout)
	defer cancel()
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
		return dnfFailure(err, problemSources)
	}
	if len(expected) == 0 {
		return toolResult{Status: toolCurrent, To: version}
	}
	// Re-resolve from cache with the owner's current locks/excludes. Reject ANY difference
	// (including a new allowed Docker dependency) before the install process is confirmed.
	args = slices.Concat(dnfSafety, []string{"--cacheonly", "upgrade"}, installed)
	installErr := confirm(prepare, args, check)
	answerCtx, answerCancel := context.WithTimeout(context.WithoutCancel(ctx), h.wait)
	defer answerCancel()
	now, silent := h.dockerAnswers(answerCtx)
	if installErr != nil {
		result := dnfFailure(installErr, problemPackageManager)
		result.To = now
		return result
	}
	if silent != nil {
		return failedUpdate(problemSilent)
	}
	return toolResult{Status: toolUpdated, To: now}
}

func dnfFailure(err error, fallback string) toolResult {
	var refusal dnfRefusal
	if errors.As(err, &refusal) {
		return refusal.result
	}
	return failedUpdate(fallback)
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

func readDNFPlan(text string) (plan []dnfChange, others []string, err error) {
	bad := func() ([]dnfChange, []string, error) { return nil, others, fmt.Errorf("unrecognized dnf transaction") }
	table, summary := false, false
	action := ""
	counts := map[string]int{}
	reported := map[string]int{}
	var previous dnfChange
	current := false
	for line := range strings.Lines(text) {
		line = strings.TrimSuffix(line, "\n")
		if line == "" {
			continue
		}
		if !table {
			if line == "Nothing to do." {
				current = true
			}
			if dnfHeader.MatchString(line) {
				table = true
			}
			continue
		}
		if line == "Transaction Summary:" {
			if summary {
				return bad()
			}
			summary = true
			continue
		}
		if summary {
			if m := dnfCount.FindStringSubmatch(line); m != nil {
				if _, exists := reported[m[1]]; exists {
					return bad()
				}
				reported[m[1]], _ = strconv.Atoi(m[2])
				continue
			}
			// These messages are emitted to stderr between the summary and confirmation.
			if strings.HasPrefix(line, "Total size of inbound packages is ") || strings.HasPrefix(line, "After this operation, ") || line == "The operation will only download packages for the transaction." {
				continue
			}
			return bad()
		}
		switch line {
		case "Upgrading:":
			action = "Upgrading"
			continue
		case "Installing:", "Installing dependencies:":
			action = "Installing"
			continue
		case "Removing:", "Removing dependent packages:", "Removing unused dependencies:":
			action = "Removing"
			continue
		case "Downgrading:":
			action = "Downgrading"
			continue
		case "Reinstalling:":
			action = "Reinstalling"
			continue
		}
		if m := dnfReplacement.FindStringSubmatch(line); m != nil {
			if (previous.action != "Upgrading" && previous.action != "Downgrading" && previous.action != "Reinstalling") || previous.name != m[1] || previous.arch != m[2] || !rpmVersion.MatchString(m[3]) {
				return bad()
			}
			plan = append(plan, dnfChange{"Replacing", m[1], m[2], m[3], m[4]})
			counts["Replacing"]++
			previous = dnfChange{}
			continue
		}
		m := dnfRow.FindStringSubmatch(line)
		if m == nil || action == "" || !rpmVersion.MatchString(m[3]) {
			return bad()
		}
		if !slices.Contains(dockerRPMPackages, m[1]) || action == "Removing" || action == "Downgrading" || action == "Reinstalling" {
			others = append(others, safeRPMPackageName(m[1]))
		}
		previous = dnfChange{action, m[1], m[2], m[3], m[4]}
		plan = append(plan, previous)
		counts[action]++
	}
	if current && !table {
		return []dnfChange{}, nil, nil
	}
	if current || !table || !summary || len(plan) == 0 || len(counts) != len(reported) {
		return bad()
	}
	for action, count := range counts {
		if reported[action] != count {
			return bad()
		}
	}
	return plan, others, nil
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
