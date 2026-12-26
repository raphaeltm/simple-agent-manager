package server

import (
	"context"
	"fmt"
	"log/slog"
	"path/filepath"
	"strings"
)

// snapshotTrees are the two trees a repository bundle holds: the files on disk and the files staged
// for commit. Both runtimes write them here, so the rule for what may be left out exists once.
type snapshotTrees struct {
	worktree, index string
	indexEnv        []string               // selects the index the index tree came from; nil is the repository's own
	skipped         []snapshotSkippedEntry // new files over the per-file limit
}

type snapshotTreeWriter struct {
	git         snapshotGitCommand
	input       snapshotGitInputCommand
	worktreeEnv []string // selects a temporary index
	excluded    []string // credential and regenerated files that must not be saved
	threshold   int64
	fit         *snapshotWIPFit
	// copyIndex copies the repository's index and returns the environment that selects the copy.
	copyIndex func(context.Context) ([]string, error)
}

func (w snapshotTreeWriter) write(ctx context.Context) (snapshotTrees, error) {
	var trees snapshotTrees
	if _, err := w.git(ctx, w.worktreeEnv, "read-tree", "HEAD"); err != nil {
		return trees, fmt.Errorf("initialize snapshot index: %w", err)
	}
	if _, err := w.git(ctx, w.worktreeEnv, "add", "-A"); err != nil {
		return trees, fmt.Errorf("stage snapshot index: %w", err)
	}
	if err := w.resetExcluded(ctx, w.worktreeEnv); err != nil {
		return trees, err
	}
	onDisk, staged := w.oversized(ctx)
	trees.skipped = oversizedSnapshotFiles(ctx, w, onDisk, staged)

	if err := w.leaveOut(ctx, w.worktreeEnv, onDisk); err != nil {
		return trees, err
	}
	var err error
	if trees.worktree, err = w.git(ctx, w.worktreeEnv, "write-tree"); err != nil {
		return trees, fmt.Errorf("write snapshot tree: %w", err)
	}

	// The repository's own index is never changed: files are taken out of a copy.
	if len(staged) > 0 || len(w.excluded) > 0 || (w.fit != nil && len(w.fit.leaveOut) > 0) {
		if trees.indexEnv, err = w.copyIndex(ctx); err != nil {
			return trees, err
		}
		if err = w.resetExcluded(ctx, trees.indexEnv); err != nil {
			return trees, err
		}
		if err = w.leaveOut(ctx, trees.indexEnv, staged); err != nil {
			return trees, err
		}
	}
	if trees.index, err = w.git(ctx, trees.indexEnv, "write-tree"); err != nil {
		return trees, fmt.Errorf("write snapshot index tree: %w", err)
	}
	return trees, nil
}

func (w snapshotTreeWriter) resetExcluded(ctx context.Context, env []string) error {
	for _, path := range w.excluded {
		if _, err := w.git(ctx, env, "reset", "--", path); err != nil {
			return fmt.Errorf("reset %q in temporary snapshot index: %w", path, err)
		}
	}
	return nil
}

// leaveOut takes files out of a temporary index.
func (w snapshotTreeWriter) leaveOut(ctx context.Context, env []string, oversized []snapshotSkippedEntry) error {
	var paths []string
	for _, entry := range oversized {
		paths = append(paths, entry.Path)
	}
	if w.fit != nil {
		paths = append(paths, w.fit.leaveOut...)
	}
	if len(paths) == 0 {
		return nil
	}
	if _, err := w.input(ctx, env, []byte(strings.Join(paths, "\x00")+"\x00"), "update-index", "-z", "--force-remove", "--stdin"); err != nil {
		return fmt.Errorf("leave files out of the snapshot index: %w", err)
	}
	return nil
}

// oversized returns the new files over the per-file limit, on disk and staged. A committed file is
// never over the limit: leaving it out would undo the change to it. The size of the whole bundle
// decides about those.
func (w snapshotTreeWriter) oversized(ctx context.Context) (onDisk, staged []snapshotSkippedEntry) {
	onDisk, err := oversizedNewSnapshotFiles(ctx, w.input, w.worktreeEnv, nil, w.threshold, "entry exceeds size threshold")
	if err == nil {
		staged, err = oversizedNewSnapshotFiles(ctx, w.input, nil, snapshotPathSet(w.excluded), w.threshold, "staged entry exceeds size threshold")
	}
	if err != nil {
		slog.Warn("Snapshot size check of new files failed; the bundle size decides", "error", err)
	}
	return onDisk, staged
}

// oversizedSnapshotFiles lists each left-out file once. A staged version that is over the limit
// while the version on disk is saved is not a lost file.
func oversizedSnapshotFiles(ctx context.Context, w snapshotTreeWriter, onDisk, staged []snapshotSkippedEntry) []snapshotSkippedEntry {
	if len(staged) == 0 {
		return onDisk
	}
	left := make(map[string]bool, len(onDisk))
	for _, entry := range onDisk {
		left[entry.Path] = true
	}
	stagedPaths := make(map[string]bool, len(staged))
	for _, entry := range staged {
		stagedPaths[entry.Path] = true
	}
	saved := make(map[string]bool)
	if output, err := w.input(ctx, w.worktreeEnv, nil, "ls-files", "-s", "-z"); err == nil {
		for _, entry := range parseSnapshotIndexEntries(output, nil) {
			saved[entry.path] = stagedPaths[entry.path] && !left[entry.path]
		}
	}
	var skipped []snapshotSkippedEntry
	for _, entry := range onDisk {
		if !stagedPaths[entry.Path] {
			skipped = append(skipped, entry)
		}
	}
	for _, entry := range staged {
		if !saved[entry.Path] {
			skipped = append(skipped, entry)
		}
	}
	return skipped
}

func oversizedNewSnapshotFiles(ctx context.Context, git snapshotGitInputCommand, env []string, excluded map[string]bool, threshold int64, reason string) ([]snapshotSkippedEntry, error) {
	added, err := addedSnapshotFiles(ctx, git, env, excluded)
	if err != nil {
		return nil, err
	}
	oversized, err := oversizedSnapshotIndexEntries(ctx, git, added, threshold, reason)
	if err != nil || len(oversized) == 0 {
		return nil, err
	}
	objects := make(map[string]string, len(added))
	for _, entry := range added {
		objects[entry.path] = entry.object
	}
	committed, err := committedSnapshotObjects(ctx, git)
	if err != nil {
		return nil, err
	}
	moved, err := movedSnapshotFiles(ctx, git, env)
	if err != nil {
		return nil, err
	}
	var skipped []snapshotSkippedEntry
	for _, entry := range oversized {
		if !committed[objects[entry.Path]] && !moved[entry.Path] {
			skipped = append(skipped, entry)
		}
	}
	return skipped, nil
}

// addedSnapshotFiles lists the files an index holds under a path that HEAD does not have.
func addedSnapshotFiles(ctx context.Context, git snapshotGitInputCommand, env []string, excluded map[string]bool) ([]snapshotIndexEntry, error) {
	output, err := git(ctx, env, nil, "diff", "--cached", "--raw", "--no-abbrev", "--no-renames", "--diff-filter=A", "-z", "HEAD", "--")
	if err != nil {
		return nil, fmt.Errorf("list new files in the snapshot: %w", err)
	}
	// Records are ":<old mode> <mode> <old object> <object> A" NUL "<path>" NUL.
	var entries []snapshotIndexEntry
	fields := strings.Split(output, "\x00")
	for index := 0; index+1 < len(fields); index += 2 {
		meta := strings.Fields(fields[index])
		path := filepath.ToSlash(filepath.Clean(fields[index+1]))
		if len(meta) == 5 && !excluded[path] {
			entries = append(entries, snapshotIndexEntry{object: meta[3], path: path})
		}
	}
	return entries, nil
}

// movedSnapshotFiles returns the new paths of committed files that were moved, also if they changed on
// the way: leaving one out would delete the file. Git decides: at least half the contents are the same,
// and changed files are compared only while there are about a thousand or fewer. It reads contents, so
// it is asked only when something has to be left out.
func movedSnapshotFiles(ctx context.Context, git snapshotGitInputCommand, env []string) (map[string]bool, error) {
	output, err := git(ctx, env, nil, "diff", "--cached", "--name-only", "-M50%", "-l1000", "--diff-filter=R", "-z", "HEAD", "--")
	if err != nil {
		return nil, fmt.Errorf("list moved files in the snapshot: %w", err)
	}
	return snapshotPathSet(strings.Split(strings.TrimSuffix(output, "\x00"), "\x00")), nil
}

// committedSnapshotObjects returns the contents HEAD holds. An added path whose content is in it is
// a renamed or copied committed file: it adds nothing to the bundle and may not be left out.
func committedSnapshotObjects(ctx context.Context, git snapshotGitInputCommand) (map[string]bool, error) {
	output, err := git(ctx, nil, nil, "ls-tree", "-r", "-z", "HEAD")
	if err != nil {
		return nil, fmt.Errorf("list committed files: %w", err)
	}
	objects := make(map[string]bool)
	for _, record := range strings.Split(output, "\x00") {
		// Records are "<mode> <type> <object>\t<path>".
		meta, _, _ := strings.Cut(record, "\t")
		if fields := strings.Fields(meta); len(fields) == 3 {
			objects[fields[2]] = true
		}
	}
	return objects, nil
}
