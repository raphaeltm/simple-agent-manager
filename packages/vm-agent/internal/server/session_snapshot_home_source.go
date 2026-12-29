package server

import (
	"archive/tar"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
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
	paths, except := scope.paths(root)
	if len(paths) > 0 {
		found, err := c.server.probeContainerSnapshotPaths(ctx, c.target, root.path, paths)
		if err != nil {
			return nil, false, err
		}
		starts, _ = snapshotScopeStarts(paths, found)
		if len(starts) == 0 {
			return nil, false, nil
		}
	}
	args := containerSnapshotInventoryArgs(root, starts, except)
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
	cmd, err := c.server.workspaceExecCommandWithEnv(ctx, c.target.containerID, c.target.user, c.target.workDir, []string{"LC_ALL=C"}, containerSnapshotTarArgs(root.path, tolerant)...)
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
	}
	waitErr := cmd.Wait()
	return snapshotTarStreamError(root.logicalName, readErr, waitErr, tolerant, stderr.String())
}

func snapshotTarStreamError(root string, readErr, waitErr error, tolerant bool, diagnostic string) error {
	if readErr != nil {
		if waitErr != nil && !errors.Is(readErr, errSnapshotArchiveWrite) {
			return fmt.Errorf("archive container snapshot root %q: %w: %s", root, readErr, strings.TrimSpace(diagnostic))
		}
		return readErr
	}
	// Do not accept tar exit 1. Its partial archive is unusable, but a fresh attempt can
	// succeed after the harness stops writing. Visitor/source failures above take precedence:
	// a permanent archive-write failure must not be hidden by a simultaneous tar mutation.
	var exit *exec.ExitError
	if !tolerant && errors.As(waitErr, &exit) && exit.ExitCode() == 1 &&
		(strings.Contains(diagnostic, "file changed as we read it") || strings.Contains(diagnostic, "File shrank by")) {
		return fmt.Errorf("%w: archive container snapshot root %q: %w: %s", errSnapshotHomeChanged, root, waitErr, strings.TrimSpace(diagnostic))
	}
	if waitErr != nil && !tolerant {
		return fmt.Errorf("archive container snapshot root %q: %w: %s", root, waitErr, strings.TrimSpace(diagnostic))
	}
	return nil
}

// visitSnapshotTar visits every file of a tar stream and reads it to its end.
func visitSnapshotTar(stream io.Reader, visit snapshotEntryVisitor) error {
	tail := &trailingZeros{reader: stream}
	reader := tar.NewReader(tail)
	for {
		header, err := reader.Next()
		if err == io.EOF {
			// tar pads its output to a full record after the end marker.
			if _, err := io.Copy(io.Discard, tail); err != nil {
				return err
			}
			if tail.count < snapshotTarEndMarkerBytes {
				// A killed tar can stop exactly between two files, which reads like a complete archive.
				return fmt.Errorf("archive stream ended early")
			}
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

// snapshotTarEndMarkerBytes is the size of the two zero blocks that end every tar.
const snapshotTarEndMarkerBytes = 1024

// trailingZeros counts the zero bytes at the end of what has been read so far.
type trailingZeros struct {
	reader io.Reader
	count  int64
}

func (z *trailingZeros) Read(p []byte) (int, error) {
	n, err := z.reader.Read(p)
	zeros := n - len(bytes.TrimRight(p[:n], "\x00"))
	if zeros == n {
		z.count += int64(n)
	} else {
		z.count = int64(zeros)
	}
	return n, err
}

// containerSnapshotInventoryArgs lists a root, or only the paths in starts, without those in except.
func containerSnapshotInventoryArgs(root snapshotArchiveRoot, starts, except []string) []string {
	args := []string{"find"}
	excluded := append(root.captureExclusions(), except...)
	if len(starts) == 0 {
		args = append(args, root.path, "-xdev", "-mindepth", "1")
	} else {
		for _, start := range starts {
			args = append(args, filepath.ToSlash(filepath.Join(root.path, start)))
		}
		args = append(args, "-xdev")
	}
	if len(excluded) > 0 {
		args = append(args, "(")
		for index, rel := range excluded {
			if index > 0 {
				args = append(args, "-o")
			}
			args = append(args, "-path", filepath.ToSlash(filepath.Join(root.path, rel)))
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
		if root.skipsCapture(rel) {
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
}

func (l localSnapshotHomeSource) roots(context.Context) ([]snapshotArchiveRoot, error) {
	home, err := l.homeDir()
	if err != nil {
		return nil, err
	}
	home = filepath.Clean(home)
	return resolveSnapshotArchiveRoots(home, os.Getenv,
		func(paths []string) (string, error) { return probeLocalSnapshotPaths(home, paths) },
		func(path string) (exists, isDir bool, err error) {
			info, err := os.Lstat(path)
			if os.IsNotExist(err) {
				return false, false, nil
			}
			return err == nil, err == nil && info.IsDir(), err
		})
}

func (l localSnapshotHomeSource) inventory(ctx context.Context, root snapshotArchiveRoot, scope snapshotScope) ([]snapshotInventoryEntry, bool, error) {
	starts := []string{root.path}
	paths, except := scope.paths(root)
	if len(paths) > 0 {
		probe, err := probeLocalSnapshotPaths(root.path, paths)
		if err != nil {
			return nil, false, err
		}
		found, _ := snapshotScopeStarts(paths, probe)
		starts = nil
		for _, rel := range found {
			starts = append(starts, filepath.Join(root.path, rel))
		}
	}
	walk := localSnapshotWalk{root: root, except: except, required: scope == snapshotScopeHarness}
	for _, start := range starts {
		err := filepath.WalkDir(start, func(path string, d os.DirEntry, pathErr error) error {
			if err := ctx.Err(); err != nil {
				return err
			}
			return walk.visit(path, d, pathErr)
		})
		if err != nil {
			return walk.entries, walk.truncated, err
		}
	}
	return walk.entries, walk.truncated, walk.firstErr
}

// localSnapshotWalk collects the entries of one scope.
type localSnapshotWalk struct {
	root      snapshotArchiveRoot
	except    []string
	required  bool
	entries   []snapshotInventoryEntry
	truncated bool
	firstErr  error // first unreadable path of an optional scope
}

func (w *localSnapshotWalk) visit(path string, d os.DirEntry, pathErr error) error {
	if pathErr != nil {
		return w.unreadable(pathErr)
	}
	if path == w.root.path {
		return nil
	}
	rel, err := filepath.Rel(w.root.path, path)
	if err != nil {
		return err
	}
	rel = filepath.ToSlash(rel)
	if w.root.skipsCapture(rel) || snapshotPathHasPrefix(rel, w.except) {
		if d.IsDir() {
			return filepath.SkipDir
		}
		return nil
	}
	info, err := d.Info()
	if err != nil {
		return w.unreadable(err)
	}
	entry := snapshotInventoryEntry{kind: snapshotFindTypeForMode(info.Mode()), size: info.Size(), rel: rel}
	if entry.kind == "l" {
		entry.linkTarget, _ = os.Readlink(path)
	}
	w.entries = append(w.entries, entry)
	// One entry past the limit is enough to know the list is too long.
	if !w.required && len(w.entries) > defaultSnapshotMaxArchiveEntries {
		w.truncated = true
		return filepath.SkipAll
	}
	return nil
}

// unreadable stops the walk of required files. Among optional files it is only remembered.
func (w *localSnapshotWalk) unreadable(err error) error {
	if w.required {
		return err
	}
	if w.firstErr == nil {
		w.firstErr = err
	}
	return nil
}

func (l localSnapshotHomeSource) stream(ctx context.Context, root snapshotArchiveRoot, rels []string, tolerant bool, visit snapshotEntryVisitor) error {
	for _, rel := range rels {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := streamLocalSnapshotEntry(ctx, filepath.Join(root.path, filepath.FromSlash(rel)), rel, tolerant, visit); err != nil {
			if tolerant && !errors.Is(err, errSnapshotArchiveWrite) && ctx.Err() == nil {
				continue
			}
			return err
		}
	}
	return nil
}

func streamLocalSnapshotEntry(ctx context.Context, path, rel string, tolerant bool, visit snapshotEntryVisitor) error {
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
	before, err := file.Stat()
	if err != nil {
		return err
	}
	if !tolerant && (!os.SameFile(info, before) || info.Size() != before.Size() || !info.ModTime().Equal(before.ModTime())) {
		return fmt.Errorf("%w: %q replaced before reading", errSnapshotHomeChanged, rel)
	}
	header := &tar.Header{Typeflag: tar.TypeReg, Mode: int64(info.Mode().Perm()), ModTime: info.ModTime(), Size: info.Size()}
	// A log can grow or shrink while it is read. tar pins the size in the header, so read
	// exactly that much, padding a shortened file the way GNU tar does.
	body := io.LimitReader(io.MultiReader(snapshotContextReader(ctx, file), zeroReader{}), info.Size())
	if err := visit(rel, header, body); err != nil {
		return err
	}
	if !tolerant {
		after, err := file.Stat()
		if err != nil {
			return err
		}
		current, err := os.Lstat(path)
		if err != nil {
			return err
		}
		if !os.SameFile(before, current) || before.Size() != after.Size() || !before.ModTime().Equal(after.ModTime()) {
			return fmt.Errorf("%w: %q changed while reading", errSnapshotHomeChanged, rel)
		}
	}
	return nil
}

// The io.Reader method cannot take a context. Bind the attempt's context to this
// synchronous adapter; it is consumed before streamLocalSnapshotEntry closes the file.
func snapshotContextReader(ctx context.Context, reader io.Reader) io.Reader {
	return snapshotReadFunc(func(p []byte) (int, error) {
		if err := ctx.Err(); err != nil {
			return 0, err
		}
		return reader.Read(p)
	})
}

type snapshotReadFunc func([]byte) (int, error)

func (read snapshotReadFunc) Read(p []byte) (int, error) { return read(p) }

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
