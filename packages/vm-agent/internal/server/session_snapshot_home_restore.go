package server

import (
	"archive/tar"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// HOME archive restore, split out of session_snapshot.go (.claude/rules/18-file-size-limits.md).

func (s *Server) downloadAndExtractSessionStateTar(ctx context.Context, downloadPath, token string, idleTimeout time.Duration, limits snapshotHomeLimits) error {
	path, err := s.downloadSnapshotArtifactToTemp(ctx, downloadPath, token, idleTimeout, "sam-session-restore-home-*.tar", limits.archiveBytes)
	if err != nil {
		return err
	}
	defer os.Remove(path)
	// Security boundary: validate the complete immutable temp archive before the
	// first filesystem mutation. The validator rejects absolute/traversing and
	// duplicate paths, links, special entries, file/child conflicts, excluded
	// credential paths, and entries outside the configured size budgets.
	if _, err := validateSnapshotHomeTar(path, limits.fileBytes, limits.contentBytes); err != nil {
		return err
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return err
	}
	home = filepath.Clean(home)
	candidates, err := externalSnapshotRootCandidates(home, os.Getenv)
	if err != nil {
		return err
	}
	destinations := map[string]string{"": home, snapshotRootAttachments: snapshotAttachmentsDir}
	for _, candidate := range candidates {
		if candidate.path != "" {
			destinations[candidate.logicalName] = candidate.path
		}
	}
	tr, closeArchive, err := openSnapshotHomeArchive(path)
	if err != nil {
		return err
	}
	defer closeArchive()
	var attachmentsErr error
	var folders restoredFolders
	for {
		header, err := tr.Next()
		if err == io.EOF {
			folders.applyModes()
			return attachmentsErr
		}
		if err != nil {
			return err
		}
		cleanName := filepath.ToSlash(filepath.Clean(header.Name))
		logicalName, relativeName, external, locationErr := snapshotArchiveLocation(cleanName)
		if locationErr != nil {
			return locationErr
		}
		destination, exists := destinations[logicalName]
		if !external {
			relativeName = cleanName
		}
		if !exists {
			return fmt.Errorf("restored runtime does not define %s state destination", logicalName)
		}
		if relativeName == "." || (attachmentsErr != nil && logicalName == snapshotRootAttachments) {
			continue
		}
		if err := folders.restoreEntry(destination, relativeName, header, tr); err != nil {
			if logicalName != snapshotRootAttachments {
				return err
			}
			attachmentsErr = attachedFilesNotRestored(destination, err)
		}
	}
}

// errAttachedFilesNotRestored means everything but the chat's attached files was restored. They are
// optional, so the wake goes on, and the agent is told (snapshotLeftOutNote).
var errAttachedFilesNotRestored = errors.New("attached files were not restored")

func attachedFilesNotRestored(destination string, err error) error {
	slog.Warn("Restoring attached files failed; continuing without them", "destination", destination, "error", err)
	return fmt.Errorf("%w: %w", errAttachedFilesNotRestored, err)
}

// onlyAttachedFilesLost separates that case from a failure that must stop the wake.
func onlyAttachedFilesLost(err error) (bool, error) {
	if errors.Is(err, errAttachedFilesNotRestored) {
		return true, nil
	}
	return false, err
}

// restoredFolders remembers the saved modes of folders. A read-only folder, such as those in a Go
// module cache, gets its mode only once its files are in it.
type restoredFolders struct {
	paths []string
	modes []os.FileMode
}

func (f *restoredFolders) applyModes() {
	for index := len(f.paths) - 1; index >= 0; index-- { // Children after their parents in the archive.
		if err := os.Chmod(f.paths[index], f.modes[index]); err != nil {
			slog.Warn("Restoring a folder's permissions failed", "path", f.paths[index], "error", err)
		}
	}
}

func (f *restoredFolders) restoreEntry(destination, relativeName string, header *tar.Header, body io.Reader) error {
	if err := ensureSafeLocalSnapshotDestination(destination); err != nil {
		return err
	}
	target := filepath.Join(destination, filepath.FromSlash(relativeName))
	if err := rejectSymlinkPath(destination, target); err != nil {
		return err
	}
	mode := header.FileInfo().Mode().Perm()
	if header.FileInfo().IsDir() {
		if err := os.MkdirAll(target, mode|0o700); err != nil { // NOSONAR gosecurity:S6096 -- the full archive and this root-confined, non-symlink target are validated above
			return err
		}
		if mode&0o700 != 0o700 {
			// It may already exist, read-only. One owned by another user keeps its mode.
			if err := os.Chmod(target, mode|0o700); os.IsPermission(err) {
				return nil
			} else if err != nil {
				return err
			}
			f.paths, f.modes = append(f.paths, target), append(f.modes, mode)
		}
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil { // NOSONAR gosecurity:S6096 -- target passed archive validation, root confinement, and symlink rejection above
		return err
	}
	file, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, mode) // NOSONAR gosecurity:S6096 -- target passed archive validation, root confinement, and symlink rejection above
	if os.IsPermission(err) {
		// The new machine's image already has this file, read-only. Replace it, as tar does.
		if removeErr := os.Remove(target); removeErr == nil {
			file, err = os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, mode) // NOSONAR gosecurity:S6096 -- same validated target
		}
	}
	if err != nil {
		return err
	}
	_, copyErr := io.Copy(file, body)
	return errors.Join(copyErr, file.Close())
}

func ensureSafeLocalSnapshotDestination(destination string) error {
	destination = filepath.Clean(destination)
	if !filepath.IsAbs(destination) || destination == string(filepath.Separator) {
		return fmt.Errorf("unsafe local snapshot destination %q", destination)
	}
	if err := rejectSymlinkPath(string(filepath.Separator), destination); err != nil {
		return err
	}
	if err := os.MkdirAll(destination, 0o700); err != nil {
		return err
	}
	return rejectSymlinkPath(string(filepath.Separator), destination)
}

// foreignSnapshotDirectories lists the archive's directories that already exist at the destination
// and belong to another user, such as a ~/.claude that a mount created. The container user can write
// inside them but cannot set their times or mode, and tar then exits 2 although every file was
// extracted. If the owners cannot be read, nothing is listed and the extraction decides, as before.
func (s *Server) foreignSnapshotDirectories(ctx context.Context, target *containerSnapshotTarget, destination string, names []string) map[string]bool {
	uid, err := s.runSnapshotWorkspaceCommand(ctx, target, nil, "id", "-u")
	var output []byte
	if err == nil {
		output, err = s.runSnapshotWorkspaceCommandBounded(ctx, target, defaultSnapshotInventoryMaxBytes, nil,
			"find", destination, "-mindepth", "1", "-xdev", "-type", "d", "!", "-uid", strings.TrimSpace(string(uid)), "-printf", "%P\\0")
	}
	if err != nil {
		slog.Warn("Could not read directory owners before restoring the snapshot home", "error", err)
		return nil
	}
	foreign := make(map[string]bool)
	for _, name := range strings.Split(string(output), "\x00") {
		if name != "" {
			foreign[name] = true
		}
	}
	existing := make(map[string]bool)
	for _, name := range names {
		if foreign[name] {
			existing[name] = true
		}
	}
	return existing
}
