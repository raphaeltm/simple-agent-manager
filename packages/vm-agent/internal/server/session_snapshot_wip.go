package server

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

func createWIPBundle(ctx context.Context, workDir string, entryThreshold int64) (string, string, []snapshotSkippedEntry, error) {
	return createWIPBundleWithGitState(ctx, workDir, entryThreshold, nil)
}

func createWIPBundleWithGitState(ctx context.Context, workDir string, entryThreshold int64, capturedState *snapshotGitState) (string, string, []snapshotSkippedEntry, error) {
	return (*Server)(nil).createWIPBundleWithGitState(ctx, workDir, entryThreshold, nil, capturedState)
}

func (s *Server) createWIPBundleWithGitState(ctx context.Context, workDir string, entryThreshold int64, fit *snapshotWIPFit, capturedState *snapshotGitState) (string, string, []snapshotSkippedEntry, error) {
	git := s.standaloneSnapshotGit(workDir)
	input := s.standaloneSnapshotGitWithInput(workDir)

	if ok, err := standaloneRepositoryPresent(workDir); err != nil || !ok {
		if err != nil {
			return "", "", nil, err
		}
		return "", "", nil, nil
	}
	if gitOperationInProgress(workDir) {
		return "", "", []snapshotSkippedEntry{{Path: workDir, Reason: "git operation in progress"}}, nil
	}
	gitState, err := captureSnapshotGitState(ctx, git)
	if err != nil {
		return "", "", nil, fmt.Errorf("resolve base commit: %w", err)
	}
	if capturedState != nil {
		*capturedState = gitState
	}
	base := gitState.BaseCommit
	if _, err := git(ctx, nil, "status", "--porcelain"); err != nil {
		return base, "", nil, fmt.Errorf("git status: %w", err)
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return base, "", nil, fmt.Errorf("resolve HOME for snapshot WIP filtering: %w", err)
	}
	excludedPaths, err := snapshotWIPExcludedPaths(workDir, home, os.Getenv)
	if err != nil {
		return base, "", nil, fmt.Errorf("resolve snapshot WIP exclusions: %w", err)
	}

	indexFile, err := os.CreateTemp("", "sam-session-index-*")
	if err != nil {
		return base, "", nil, err
	}
	indexPath := indexFile.Name()
	_ = indexFile.Close()
	_ = os.Remove(indexPath)
	defer os.Remove(indexPath)
	var copiedIndex string
	defer func() { _ = os.Remove(copiedIndex) }()
	gitEnv := []string{"GIT_INDEX_FILE=" + indexPath}
	trees, err := snapshotTreeWriter{
		git: git, input: input, worktreeEnv: gitEnv, excluded: excludedPaths, threshold: entryThreshold, fit: fit,
		copyIndex: func(ctx context.Context) ([]string, error) {
			copied, err := copyRepositoryIndex(ctx, workDir)
			copiedIndex = copied
			return []string{"GIT_INDEX_FILE=" + copied}, err
		},
	}.write(ctx)
	skipped := trees.skipped
	if err != nil {
		return base, "", skipped, err
	}
	commitEnv := append(gitEnv, "GIT_AUTHOR_NAME=SAM Snapshot", "GIT_AUTHOR_EMAIL=snapshot@localhost", "GIT_COMMITTER_NAME=SAM Snapshot", "GIT_COMMITTER_EMAIL=snapshot@localhost")
	worktreeCommit, err := git(ctx, commitEnv, "commit-tree", trees.worktree, "-p", base, "-m", "SAM session worktree snapshot")
	if err != nil {
		return base, "", skipped, fmt.Errorf("create snapshot worktree commit: %w", err)
	}
	indexCommit, err := git(ctx, commitEnv, "commit-tree", trees.index, "-p", base, "-m", "SAM session index snapshot")
	if err != nil {
		return base, "", skipped, fmt.Errorf("create snapshot index commit: %w", err)
	}
	bundle, err := os.CreateTemp("", "sam-session-wip-*.bundle")
	if err != nil {
		return base, "", skipped, err
	}
	bundlePath := bundle.Name()
	_ = bundle.Close()
	snapshotRefPrefix := "refs/sam/session-snapshot/" + strings.TrimSuffix(filepath.Base(bundlePath), ".bundle")
	worktreeRef := snapshotRefPrefix + "/worktree"
	indexRef := snapshotRefPrefix + "/index"
	if _, err := git(ctx, nil, "update-ref", worktreeRef, worktreeCommit); err != nil {
		_ = os.Remove(bundlePath)
		return base, "", skipped, fmt.Errorf("create snapshot worktree ref: %w", err)
	}
	if _, err := git(ctx, nil, "update-ref", indexRef, indexCommit); err != nil {
		_, _ = git(context.Background(), nil, "update-ref", "-d", worktreeRef)
		_ = os.Remove(bundlePath)
		return base, "", skipped, fmt.Errorf("create snapshot index ref: %w", err)
	}
	defer func() {
		_, _ = git(context.Background(), nil, "update-ref", "-d", worktreeRef)
		_, _ = git(context.Background(), nil, "update-ref", "-d", indexRef)
	}()
	basis, err := snapshotWIPBundleBasis(ctx, git, input, worktreeRef, func(ctx context.Context) (string, error) { return snapshotRemoteAdvertisement(ctx, workDir, s, nil) })
	if err != nil {
		_ = os.Remove(bundlePath)
		return base, "", skipped, err
	}
	revisions := append([]string{worktreeRef, indexRef}, basis...)
	if _, err := input(ctx, nil, []byte(strings.Join(revisions, "\n")+"\n"), "bundle", "create", bundlePath, "--stdin"); err != nil {
		_ = os.Remove(bundlePath)
		return base, "", skipped, fmt.Errorf("create git bundle: %w", err)
	}
	info, err := os.Stat(bundlePath)
	if err == nil {
		err = fit.check(ctx, input, info.Size(), gitEnv, trees.indexEnv)
	}
	if err != nil {
		_ = os.Remove(bundlePath)
		return base, "", skipped, err
	}
	return base, bundlePath, skipped, nil
}

func gitOperationInProgress(workDir string) bool {
	gitDir := filepath.Join(workDir, ".git")
	for _, marker := range []string{"MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply"} {
		if _, err := os.Stat(filepath.Join(gitDir, marker)); err == nil {
			return true
		}
	}
	return false
}

func snapshotWIPExcludedPaths(workDir, home string, getenv func(string) string) ([]string, error) {
	workDir = filepath.Clean(workDir)
	if !filepath.IsAbs(workDir) || workDir == string(filepath.Separator) {
		return nil, fmt.Errorf("unsafe snapshot WIP worktree %q", workDir)
	}
	candidates, err := externalSnapshotRootCandidates(filepath.Clean(home), getenv)
	if err != nil {
		return nil, err
	}
	excluded := make(map[string]bool)
	for _, candidate := range candidates {
		if candidate.path == "" || !pathWithinRoot(workDir, candidate.path) {
			continue
		}
		rootRelative, relErr := filepath.Rel(workDir, candidate.path)
		if relErr != nil {
			return nil, relErr
		}
		for sensitivePath := range snapshotRootExcludeFiles[candidate.logicalName] {
			relativePath := filepath.ToSlash(filepath.Clean(filepath.Join(rootRelative, filepath.FromSlash(sensitivePath))))
			if relativePath == "." || relativePath == ".." || strings.HasPrefix(relativePath, "../") {
				return nil, fmt.Errorf("unsafe snapshot WIP exclusion %q", relativePath)
			}
			excluded[relativePath] = true
		}
	}
	paths := mapKeys(excluded)
	return paths, nil
}

func snapshotPathSet(paths []string) map[string]bool {
	set := make(map[string]bool, len(paths))
	for _, path := range paths {
		set[filepath.ToSlash(filepath.Clean(path))] = true
	}
	return set
}

// copyRepositoryIndex copies the repository's index file to a temp path so a
// filtered index tree can be written via GIT_INDEX_FILE without mutating the
// real index. The caller must remove the returned path.
func copyRepositoryIndex(ctx context.Context, workDir string) (string, error) {
	indexPath, err := runStandaloneGitCommand(ctx, workDir, nil, "rev-parse", "--git-path", "index")
	if err != nil {
		return "", fmt.Errorf("resolve index path: %w", err)
	}
	indexPath = strings.TrimSpace(indexPath)
	if !filepath.IsAbs(indexPath) {
		indexPath = filepath.Join(workDir, indexPath)
	}
	data, err := os.ReadFile(indexPath)
	if err != nil {
		return "", fmt.Errorf("read index: %w", err)
	}
	tmp, err := os.CreateTemp("", "sam-session-index-copy-*")
	if err != nil {
		return "", err
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmp.Name())
		return "", err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmp.Name())
		return "", err
	}
	return tmp.Name(), nil
}
