package server

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"log/slog"
	"os"
	"sort"
	"strings"
)

// snapshotBundleHeaderMaxBytes bounds how much of a downloaded bundle is read
// while looking for its prerequisites. A WIP bundle header is a version line,
// at most a few prerequisite lines and two refs: a few hundred bytes.
const snapshotBundleHeaderMaxBytes = 1024 * 1024

// snapshotWIPBundleBasis excludes only commits advertised by origin right now.
// A cached origin/HEAD can be missing, behind, or unrelated after a history
// restart. The default and retained commit archives cover published history
// without trusting deleted remote-tracking refs. A capability-verified filtered
// refresh obtains missing commit ancestry. The archive/* namespace must contain
// retained commit tags; malformed blob/tree archives violate that contract and
// can bypass Git filtering. Feature branches and ordinary tags are not bases.
func snapshotWIPBundleBasis(ctx context.Context, git snapshotGitCommand, input snapshotGitInputCommand, snapshotRef string, advertise func(context.Context) (string, error)) ([]string, error) {
	remotes, err := git(ctx, nil, "remote")
	if err != nil {
		return nil, fmt.Errorf("list snapshot remotes: %w", err)
	}
	hasOrigin := false
	for _, remote := range strings.Fields(remotes) {
		if remote == "origin" {
			hasOrigin = true
		}
	}
	if !hasOrigin {
		return nil, nil
	} // A local-only repository has no fetchable history.
	advertised, err := advertise(ctx)
	if err != nil {
		return nil, fmt.Errorf("verify snapshot remote history: %w", err)
	}
	refs, filterSupported := snapshotPublishedAdvertisements(advertised)
	tips := make(map[string]bool)
	for ref, tip := range refs {
		if _, peeled := refs[ref+"^{}"]; !peeled {
			tips[tip] = true
		}
	}
	commits := make([]string, 0, len(tips))
	for tip := range tips {
		commits = append(commits, tip)
	}
	sort.Strings(commits)
	if len(commits) == 0 {
		return nil, nil
	}
	basis, missing, err := snapshotLocalPublishedTips(ctx, input, commits)
	if err != nil {
		return nil, err
	}
	defaultMissing := false
	for _, tip := range missing {
		if tip == refs["HEAD"] {
			defaultMissing = true
		}
	}
	if defaultMissing && filterSupported {
		if err := refreshSnapshotPublishedHistory(ctx, input, []string{refs["HEAD"]}); err != nil {
			return nil, err
		}
		basis, missing, err = snapshotLocalPublishedTips(ctx, input, commits)
		if err != nil {
			return nil, err
		}
	}
	boundary, uncoveredRoot, err := snapshotPublishedBoundary(ctx, input, snapshotRef, basis)
	if err != nil {
		return nil, err
	}
	if !uncoveredRoot {
		return boundary, nil
	}
	// An archive is needed only for a checkout whose lineage is no longer covered
	// by the default branch. Never refresh unrelated archives for ordinary sleeps.
	// Request annotated tag objects, not unknown-type peeled/lightweight tips: an
	// explicit wanted blob bypasses even tree:0 filtering.
	var archiveObjects []string
	missingSet := make(map[string]bool, len(missing))
	for _, tip := range missing {
		missingSet[tip] = true
	}
	for ref, tagObject := range refs {
		if peeled, ok := refs[ref+"^{}"]; ok && missingSet[peeled] {
			archiveObjects = append(archiveObjects, tagObject)
		}
	}
	if len(archiveObjects) > 0 && filterSupported {
		sort.Strings(archiveObjects)
		if err := refreshSnapshotPublishedHistory(ctx, input, archiveObjects); err != nil {
			return nil, err
		}
		basis, _, err = snapshotLocalPublishedTips(ctx, input, commits)
		if err != nil {
			return nil, err
		}
		boundary, _, err = snapshotPublishedBoundary(ctx, input, snapshotRef, basis)
		return boundary, err
	}
	if defaultMissing && !filterSupported {
		return nil, fmt.Errorf("snapshot published history is unavailable locally and origin does not advertise commit-only fetch support")
	}
	return boundary, nil
}

// writeSnapshotBundle bundles the saved work. The bundle normally carries every commit that the default
// branch does not have, because other branches can be deleted during the sleep. That needs the Git
// host: for what it has published, and in a clone without old file contents also for old files that
// were never read here. When the host does not help, the same bundle is made from what is on disk. Only
// if files are missing for that, the save also leaves out what this clone knows was pushed to any
// branch. Everything that is only in this workspace is still in it, and the wake gets the rest from the
// host (ensureSnapshotBundlePrerequisites).
func writeSnapshotBundle(ctx context.Context, git snapshotGitCommand, input snapshotGitInputCommand, path, worktreeRef, indexRef string, advertise func(context.Context) (string, error)) error {
	refs := []string{worktreeRef, indexRef}
	basis, err := snapshotWIPBundleBasis(ctx, git, input, worktreeRef, advertise)
	if err == nil {
		if err = createSnapshotBundle(ctx, input, path, append(refs, basis...), snapshotStalledDownloadOptions...); err == nil {
			return nil
		}
		err = fmt.Errorf("create git bundle: %w", err)
	}
	for _, published := range []string{"refs/remotes/origin/HEAD", "refs/remotes/origin"} {
		pushed, listErr := git(ctx, nil, "for-each-ref", "--format=^%(objectname)", published)
		if listErr != nil || pushed == "" {
			continue
		}
		boundary, _, localErr := snapshotPublishedBoundary(ctx, input, worktreeRef, strings.Fields(pushed))
		if localErr == nil {
			localErr = createSnapshotBundle(ctx, input, path, append(refs, boundary...), "-c", "protocol.allow=never")
		}
		if localErr == nil {
			slog.Warn("Saved the workspace from what is on disk, because asking the Git host failed",
				"needsPushedBranches", published == "refs/remotes/origin", "error", err)
			return nil
		}
		err = fmt.Errorf("%w (from disk, without %s: %w)", err, published, localErr)
	}
	return err
}

// snapshotStalledDownloadOptions stop a download that receives nothing for a minute, so that a host
// that accepts requests and never answers leaves time for a save without it. Git's own
// GIT_HTTP_LOW_SPEED_LIMIT and GIT_HTTP_LOW_SPEED_TIME override them.
var snapshotStalledDownloadOptions = []string{"-c", "http.lowSpeedLimit=1", "-c", "http.lowSpeedTime=60"}

// snapshotBundleMaxArguments bounds the revisions passed as arguments, well below the system's limit.
const snapshotBundleMaxArguments = 1000

// createSnapshotBundle writes the revisions to a bundle. `git bundle create --stdin` before git 2.31
// (Debian 11, Ubuntu 20.04) ignores the refs it reads and refuses "to create empty bundle", so the
// revisions are arguments unless there are too many.
func createSnapshotBundle(ctx context.Context, input snapshotGitInputCommand, path string, revisions []string, options ...string) error {
	args := append(append([]string{}, options...), "bundle", "create", path)
	if len(revisions) <= snapshotBundleMaxArguments {
		_, err := input(ctx, nil, nil, append(args, revisions...)...)
		return err
	}
	_, err := input(ctx, nil, []byte(strings.Join(revisions, "\n")+"\n"), append(args, "--stdin")...)
	return err
}

// Only the remote default and history archives have a retention contract.
// Installations retain refs/tags/archive/* until dependent snapshots expire;
// arbitrary tags and feature branches can be deleted as soon as a PR closes.
func snapshotPublishedAdvertisements(advertised string) (map[string]string, bool) {
	refs := make(map[string]string)
	filterSupported := false
	for _, line := range strings.Split(advertised, "\n") {
		if _, caps, ok := strings.Cut(line, "< fetch="); ok {
			for _, capability := range strings.Fields(caps) {
				if capability == "filter" {
					filterSupported = true
				}
			}
		}
		fields := strings.Fields(line)
		if len(fields) == 2 && (fields[1] == "HEAD" || strings.HasPrefix(fields[1], "refs/tags/archive/")) && isSnapshotObjectID(fields[0]) {
			refs[fields[1]] = fields[0]
		}
	}
	return refs, filterSupported
}

func refreshSnapshotPublishedHistory(ctx context.Context, input snapshotGitInputCommand, tips []string) error {
	// Command-scoped promisor settings prevent fetch from converting the caller's
	// repository to a partial clone or changing future user fetch defaults.
	// Disable automatic maintenance: capture must not start a detached repack of
	// repository history after its bounded command has returned.
	args := append(append([]string{}, snapshotStalledDownloadOptions...), "-c", "protocol.version=2", "-c", "remote.origin.promisor=true", "-c", "remote.origin.partialclonefilter=tree:0", "-c", "maintenance.auto=false", "-c", "gc.auto=0", "fetch", "--filter=tree:0", "--no-tags", "--no-write-fetch-head", "--stdin", "--", "origin")
	_, err := input(ctx, nil, []byte(strings.Join(tips, "\n")+"\n"), args...)
	if err != nil {
		return fmt.Errorf("refresh snapshot published commit ancestry: %w", err)
	}
	return nil
}

// Choose existing local boundaries using commit ancestry only. Excluding a
// fetched tip itself would make pack-objects lazily fetch its trees/blobs.
func snapshotPublishedBoundary(ctx context.Context, input snapshotGitInputCommand, snapshotRef string, basis []string) ([]string, bool, error) {
	revisions := append([]string{snapshotRef}, basis...)
	output, err := input(ctx, []string{"GIT_NO_LAZY_FETCH=1"}, []byte(strings.Join(revisions, "\n")+"\n"), "-c", "protocol.allow=never", "rev-list", "--parents", "--boundary", "--stdin")
	if err != nil {
		return nil, false, fmt.Errorf("resolve snapshot published boundary: %w", err)
	}
	var boundary []string
	uncoveredRoot := false
	for _, line := range strings.Split(output, "\n") {
		fields := strings.Fields(line)
		if len(fields) == 0 {
			continue
		}
		if strings.HasPrefix(fields[0], "-") && isSnapshotObjectID(fields[0][1:]) {
			boundary = append(boundary, "^"+fields[0][1:])
		} else if len(fields) == 1 && isSnapshotObjectID(fields[0]) {
			uncoveredRoot = true
		}
	}
	return boundary, uncoveredRoot, nil
}

// snapshotLocalPublishedTips checks all advertised tips with one process, including
// after a metadata refresh; tag count must not turn into one docker exec per tip.
func snapshotLocalPublishedTips(ctx context.Context, input snapshotGitInputCommand, commits []string) (basis, missing []string, err error) {
	checked, err := input(ctx, []string{"GIT_NO_LAZY_FETCH=1"}, []byte(strings.Join(commits, "\n")+"\n"), "-c", "protocol.allow=never", "cat-file", "--batch-check=%(objectname) %(objecttype)")
	if err != nil {
		return nil, nil, fmt.Errorf("check snapshot remote tips: %w", err)
	}
	wanted := make(map[string]bool, len(commits))
	for _, commit := range commits {
		wanted[commit] = true
	}
	for _, line := range strings.Split(checked, "\n") {
		fields := strings.Fields(line)
		if len(fields) != 2 || !wanted[fields[0]] {
			continue
		}
		if fields[1] == "missing" {
			missing = append(missing, fields[0])
		}
		if fields[1] == "commit" {
			basis = append(basis, "^"+fields[0])
		}
	}
	return basis, missing, nil
}

// snapshotBundlePrerequisites lists the commits a Git bundle requires the
// receiving repository to already contain (its "-<oid>" header lines, in both
// the v2 and v3 formats). Self-contained bundles, including every bundle
// written before snapshotWIPBundleBasis existed, have none.
func snapshotBundlePrerequisites(path string) ([]string, error) {
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	reader := bufio.NewReader(io.LimitReader(file, snapshotBundleHeaderMaxBytes))
	signature, err := reader.ReadString('\n')
	if err != nil {
		return nil, fmt.Errorf("read snapshot bundle header: %w", err)
	}
	if signature = strings.TrimSpace(signature); signature != "# v2 git bundle" && signature != "# v3 git bundle" {
		return nil, fmt.Errorf("snapshot bundle has unsupported header %q", signature)
	}
	var prerequisites []string
	for {
		line, err := reader.ReadString('\n')
		if err != nil {
			return nil, fmt.Errorf("snapshot bundle header is truncated: %w", err)
		}
		line = strings.TrimRight(line, "\r\n")
		if line == "" {
			return prerequisites, nil
		}
		if !strings.HasPrefix(line, "-") {
			continue
		}
		commit, _, _ := strings.Cut(strings.TrimPrefix(line, "-"), " ")
		if !isSnapshotObjectID(commit) {
			return nil, fmt.Errorf("snapshot bundle prerequisite %q is not a full Git object ID", commit)
		}
		prerequisites = append(prerequisites, commit)
	}
}

// ensureSnapshotBundlePrerequisites makes every prerequisite commit available
// before `git fetch <bundle>`, which otherwise fails with "Repository lacks
// these prerequisite commits". A wake clone normally has them, because they are
// default-branch history. If it does not (a single-branch clone, or a clone
// older than the default branch it was captured against), origin's branches are
// refreshed once, and any commit still missing is recovered the same way the
// saved HEAD is.
func ensureSnapshotBundlePrerequisites(ctx context.Context, git snapshotGitCommand, bundlePath string, state snapshotGitState) error {
	prerequisites, err := snapshotBundlePrerequisites(bundlePath)
	if err != nil {
		return err
	}
	var missing []string
	for _, commit := range prerequisites {
		if !snapshotCommitAvailable(ctx, git, commit) {
			missing = append(missing, commit)
		}
	}
	if len(missing) == 0 {
		return nil
	}
	for _, remote := range snapshotFetchRemotes(ctx, git, state.Git) {
		_, _ = git(ctx, nil, "fetch", "--no-tags", "--", remote)
	}
	for _, commit := range missing {
		if err := ensureSnapshotCommitAvailable(ctx, git, snapshotGitState{BaseCommit: commit, Git: state.Git}); err != nil {
			return fmt.Errorf("restore snapshot bundle prerequisite %s: %w", commit, err)
		}
	}
	return nil
}
