package server

import (
	"archive/tar"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strconv"
	"strings"
)

// snapshotHomeSource reads the files a snapshot saves from outside the repository. The container
// (VM) and local (Instant) runtimes differ only here; what is saved, and what happens when
// something does not fit, is decided once in snapshotHomeArchiver (rule 61).
type snapshotHomeSource interface {
	// roots returns the harness roots outside HOME, the attached files, then HOME.
	roots(ctx context.Context) ([]snapshotArchiveRoot, error)
	// inventory lists one scope of a root. A failure still returns what was read; truncated
	// means the list was cut short.
	inventory(ctx context.Context, root snapshotArchiveRoot, scope snapshotScope) (entries []snapshotInventoryEntry, truncated bool, err error)
	// stream visits the given entries in order. With tolerant set, unreadable entries are left
	// out instead of failing.
	stream(ctx context.Context, root snapshotArchiveRoot, rels []string, tolerant bool, visit snapshotEntryVisitor) error
}

type snapshotEntryVisitor func(rel string, header *tar.Header, body io.Reader) error

// --- container runtime ---

type containerSnapshotHomeSource struct {
	server *Server
	target *containerSnapshotTarget
}

func (c containerSnapshotHomeSource) roots(ctx context.Context) ([]snapshotArchiveRoot, error) {
	return c.server.resolveContainerSnapshotArchiveRoots(ctx, c.target)
}

func (c containerSnapshotHomeSource) inventory(ctx context.Context, root snapshotArchiveRoot, scope snapshotScope) ([]snapshotInventoryEntry, bool, error) {
	var starts []string
	if paths := scope.homePaths(); root.logicalName == "" && len(paths) > 0 {
		found, err := c.server.runSnapshotWorkspaceCommand(ctx, c.target, nil, containerHomeProbeArgs(root.path, paths)...)
		if err != nil {
			return nil, false, fmt.Errorf("find saved folders in container HOME: %w", err)
		}
		for _, rel := range strings.Split(string(found), "\x00") {
			if slices.Contains(paths, rel) {
				starts = append(starts, rel)
			}
		}
		if len(starts) == 0 {
			return nil, false, nil
		}
	}
	args := containerSnapshotInventoryArgs(root.path, root.logicalName, starts)
	cmd, err := c.server.workspaceExecCommand(ctx, c.target.containerID, c.target.user, c.target.workDir, args...)
	if err != nil {
		return nil, false, err
	}
	stdout := &cappedBuffer{maxBytes: defaultSnapshotInventoryMaxBytes}
	stderr := newTailBuffer(snapshotCommandStderrBytes)
	cmd.Stdout, cmd.Stderr = stdout, stderr
	runErr := cmd.Run()
	if runErr != nil {
		runErr = fmt.Errorf("inventory container snapshot root %q: %w: %s", root.logicalName, runErr, strings.TrimSpace(stderr.String()))
	}
	entries, parseErr := parseContainerSnapshotInventory(stdout.buffer.Bytes(), root, stdout.exceeded)
	if parseErr != nil {
		return nil, false, parseErr
	}
	return entries, stdout.exceeded, runErr
}

func (c containerSnapshotHomeSource) stream(ctx context.Context, root snapshotArchiveRoot, rels []string, tolerant bool, visit snapshotEntryVisitor) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	cmd, err := c.server.workspaceExecCommand(ctx, c.target.containerID, c.target.user, c.target.workDir, containerSnapshotTarArgs(root.path, tolerant)...)
	if err != nil {
		return err
	}
	var list bytes.Buffer
	for _, rel := range rels {
		list.WriteString(rel)
		list.WriteByte(0)
	}
	cmd.Stdin = &list
	cmd.WaitDelay = c.server.sessionSnapshotProgressReportTimeout()
	stderr := newTailBuffer(snapshotCommandStderrBytes)
	cmd.Stderr = stderr
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	readErr := visitSnapshotTar(stdout, visit)
	if readErr != nil {
		cancel()
	} else {
		// tar pads its output to a full record after the end marker.
		_, readErr = io.Copy(io.Discard, stdout)
	}
	waitErr := cmd.Wait()
	if readErr != nil {
		if waitErr != nil && !errors.Is(readErr, errSnapshotArchiveWrite) {
			return fmt.Errorf("archive container snapshot root %q: %w: %s", root.logicalName, readErr, strings.TrimSpace(stderr.String()))
		}
		return readErr
	}
	if waitErr != nil && !tolerant {
		return fmt.Errorf("archive container snapshot root %q: %w: %s", root.logicalName, waitErr, strings.TrimSpace(stderr.String()))
	}
	return nil
}

func visitSnapshotTar(stream io.Reader, visit snapshotEntryVisitor) error {
	reader := tar.NewReader(stream)
	for {
		header, err := reader.Next()
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
		if header.Typeflag != tar.TypeDir && header.Typeflag != tar.TypeReg {
			continue // Replaced by a link or special file since the inventory.
		}
		if err := visit(filepath.ToSlash(filepath.Clean(header.Name)), header, reader); err != nil {
			return err
		}
	}
}

func containerSnapshotTarArgs(rootPath string, tolerant bool) []string {
	args := []string{"tar", "--hard-dereference", "--null", "--verbatim-files-from", "--no-recursion"}
	if tolerant {
		args = append(args, "--ignore-failed-read")
	}
	return append(args, "-C", rootPath, "-cf", "-", "-T", "-")
}

// containerHomeProbeArgs lists which of the given HOME paths exist, looking only at their parents.
func containerHomeProbeArgs(home string, paths []string) []string {
	visit := make(map[string]bool)
	depth := 1
	for _, rel := range paths {
		depth = max(depth, strings.Count(rel, "/")+1)
		for ; rel != "."; rel = filepath.ToSlash(filepath.Dir(rel)) {
			visit[rel] = true
		}
	}
	args := []string{"find", home, "-mindepth", "1", "-maxdepth", strconv.Itoa(depth), "!", "("}
	for index, rel := range mapKeys(visit) {
		if index > 0 {
			args = append(args, "-o")
		}
		args = append(args, "-path", filepath.ToSlash(filepath.Join(home, rel)))
	}
	return append(args, ")", "-prune", "-o", "-printf", "%P\\0")
}

// containerSnapshotInventoryArgs lists a root. starts, when set, are the HOME paths to list;
// otherwise the whole root is listed, without the HOME paths that have their own scope.
func containerSnapshotInventoryArgs(root, logicalName string, starts []string) []string {
	args := []string{"find"}
	prefixes := homeExcludePrefixes
	files := homeExcludeFiles
	if logicalName != "" {
		prefixes = snapshotRootExcludePrefixes[logicalName]
		files = snapshotRootExcludeFiles[logicalName]
	}
	excluded := append(append([]string{}, prefixes...), snapshotCaptureExcludePrefixes(logicalName)...)
	excluded = append(excluded, mapKeys(files)...)
	if len(starts) == 0 {
		args = append(args, root, "-xdev", "-mindepth", "1")
		if logicalName == "" {
			excluded = append(excluded, snapshotSeparateHomePaths()...)
		}
	} else {
		for _, start := range starts {
			args = append(args, filepath.ToSlash(filepath.Join(root, start)))
		}
		args = append(args, "-xdev")
	}
	if len(excluded) > 0 {
		args = append(args, "(")
		for index, rel := range excluded {
			if index > 0 {
				args = append(args, "-o")
			}
			args = append(args, "-path", filepath.ToSlash(filepath.Join(root, rel)))
		}
		args = append(args, ")", "-prune", "-o")
	}
	return append(args, "-printf", "%y\\0%s\\0%l\\0%p\\0")
}

// containerSnapshotInventoryFields is the number of NUL-separated fields find prints per entry
// (containerSnapshotInventoryArgs): type, size, link target (empty unless a link), path.
const containerSnapshotInventoryFields = 4

func parseContainerSnapshotInventory(inventory []byte, root snapshotArchiveRoot, truncated bool) ([]snapshotInventoryEntry, error) {
	fields := bytes.Split(inventory, []byte{0})
	fields = fields[:len(fields)-1] // Everything after the last NUL is empty, or a cut-off field.
	if extra := len(fields) % containerSnapshotInventoryFields; extra != 0 {
		if !truncated {
			return nil, fmt.Errorf("invalid container HOME inventory")
		}
		fields = fields[:len(fields)-extra]
	}
	entries := make([]snapshotInventoryEntry, 0, len(fields)/containerSnapshotInventoryFields)
	for index := 0; index < len(fields); index += containerSnapshotInventoryFields {
		size, err := strconv.ParseInt(string(fields[index+1]), 10, 64)
		if err != nil || size < 0 {
			return nil, fmt.Errorf("invalid container HOME entry size")
		}
		rel, err := filepath.Rel(root.path, string(fields[index+3]))
		if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, "../") {
			return nil, fmt.Errorf("invalid container HOME entry path")
		}
		rel = filepath.ToSlash(rel)
		if shouldSkipSnapshotCapturePath(root.logicalName, rel) {
			continue
		}
		entries = append(entries, snapshotInventoryEntry{kind: string(fields[index]), size: size, rel: rel, linkTarget: string(fields[index+2])})
	}
	return entries, nil
}

func mapKeys(values map[string]bool) []string {
	keys := make([]string, 0, len(values))
	for key := range values {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	return keys
}

// --- local runtime ---

type localSnapshotHomeSource struct {
	homeDir func() (string, error)
	// homeOnly leaves out the roots outside HOME.
	homeOnly bool
}

func (l localSnapshotHomeSource) roots(context.Context) ([]snapshotArchiveRoot, error) {
	home, err := l.homeDir()
	if err != nil {
		return nil, err
	}
	home = filepath.Clean(home)
	var roots []snapshotArchiveRoot
	if !l.homeOnly {
		external, err := resolveLocalExternalSnapshotRoots(home)
		if err != nil {
			return nil, err
		}
		external = append(external, snapshotAttachmentsRoot(home)...)
		for _, root := range external {
			info, statErr := os.Lstat(root.path)
			if os.IsNotExist(statErr) {
				continue
			}
			if statErr != nil {
				return nil, statErr
			}
			if !info.IsDir() {
				return nil, fmt.Errorf("snapshot state root %q is not a directory", root.logicalName)
			}
			roots = append(roots, root)
		}
	}
	return append(roots, snapshotArchiveRoot{path: home}), nil
}

func (l localSnapshotHomeSource) inventory(ctx context.Context, root snapshotArchiveRoot, scope snapshotScope) ([]snapshotInventoryEntry, bool, error) {
	required := scope == snapshotScopeHarness
	starts := []string{root.path}
	wholeHome := false
	if paths := scope.homePaths(); root.logicalName != "" {
		// Roots outside HOME belong to one scope as a whole.
	} else if len(paths) == 0 {
		wholeHome = true
	} else {
		starts = nil
		for _, rel := range paths {
			path := filepath.Join(root.path, rel)
			if _, err := os.Lstat(path); err == nil {
				starts = append(starts, path)
			} else if !os.IsNotExist(err) {
				return nil, false, err
			}
		}
	}
	separate := snapshotSeparateHomePaths()
	var entries []snapshotInventoryEntry
	var firstErr error
	truncated := false
	for _, start := range starts {
		walkErr := filepath.WalkDir(start, func(path string, d os.DirEntry, pathErr error) error {
			if err := ctx.Err(); err != nil {
				return err
			}
			if pathErr != nil {
				if required {
					return pathErr
				}
				if firstErr == nil {
					firstErr = pathErr
				}
				return nil
			}
			if path == root.path {
				return nil
			}
			rel, err := filepath.Rel(root.path, path)
			if err != nil {
				return err
			}
			rel = filepath.ToSlash(rel)
			if shouldSkipSnapshotCapturePath(root.logicalName, rel) || (wholeHome && snapshotPathHasPrefix(rel, separate)) {
				if d.IsDir() {
					return filepath.SkipDir
				}
				return nil
			}
			info, err := d.Info()
			if err != nil {
				if required {
					return err
				}
				if firstErr == nil {
					firstErr = err
				}
				return nil
			}
			entry := snapshotInventoryEntry{kind: snapshotFindTypeForMode(info.Mode()), size: info.Size(), rel: rel}
			if entry.kind == "l" {
				entry.linkTarget, _ = os.Readlink(path)
			}
			entries = append(entries, entry)
			// One entry past the limit is enough to know the list is too long.
			if !required && len(entries) > defaultSnapshotMaxArchiveEntries {
				truncated = true
				return filepath.SkipAll
			}
			return nil
		})
		if walkErr != nil {
			return entries, truncated, walkErr
		}
	}
	return entries, truncated, firstErr
}

func (l localSnapshotHomeSource) stream(ctx context.Context, root snapshotArchiveRoot, rels []string, tolerant bool, visit snapshotEntryVisitor) error {
	for _, rel := range rels {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := streamLocalSnapshotEntry(ctx, filepath.Join(root.path, filepath.FromSlash(rel)), rel, visit); err != nil {
			if tolerant && !errors.Is(err, errSnapshotArchiveWrite) && ctx.Err() == nil {
				continue
			}
			return err
		}
	}
	return nil
}

func streamLocalSnapshotEntry(ctx context.Context, path, rel string, visit snapshotEntryVisitor) error {
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if info.IsDir() {
		return visit(rel, &tar.Header{Typeflag: tar.TypeDir, Mode: int64(info.Mode().Perm()), ModTime: info.ModTime()}, nil)
	}
	if !info.Mode().IsRegular() {
		return nil // Replaced by a link or special file since the inventory.
	}
	file, err := os.Open(path)
	if err != nil {
		return err
	}
	defer file.Close()
	header := &tar.Header{Typeflag: tar.TypeReg, Mode: int64(info.Mode().Perm()), ModTime: info.ModTime(), Size: info.Size()}
	// A log can grow or shrink while it is read. tar pins the size in the header, so read
	// exactly that much, padding a shortened file the way GNU tar does.
	body := io.LimitReader(io.MultiReader(&contextReader{ctx: ctx, reader: file}, zeroReader{}), info.Size())
	return visit(rel, header, body)
}

type contextReader struct {
	ctx    context.Context
	reader io.Reader
}

func (r *contextReader) Read(p []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.reader.Read(p)
}

type zeroReader struct{}

func (zeroReader) Read(p []byte) (int, error) {
	clear(p)
	return len(p), nil
}

func snapshotFindTypeForMode(mode os.FileMode) string {
	switch {
	case mode.IsRegular():
		return "f"
	case mode.IsDir():
		return "d"
	case mode&os.ModeSymlink != 0:
		return "l"
	case mode&os.ModeSocket != 0:
		return "s"
	case mode&os.ModeNamedPipe != 0:
		return "p"
	case mode&os.ModeCharDevice != 0:
		return "c"
	case mode&os.ModeDevice != 0:
		return "b"
	default:
		return "?"
	}
}

func snapshotAttachmentsRoot(home string) []snapshotArchiveRoot {
	if pathWithinRoot(home, snapshotAttachmentsDir) {
		return nil
	}
	return []snapshotArchiveRoot{{logicalName: snapshotRootAttachments, path: snapshotAttachmentsDir}}
}
