package server

import (
	"archive/tar"
	"context"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// HOME archive restore, split out of session_snapshot.go (.claude/rules/18-file-size-limits.md).

func (s *Server) downloadAndExtractTar(ctx context.Context, downloadPath, token string, idleTimeout time.Duration) error {
	return s.downloadAndExtractSessionStateTar(ctx, downloadPath, token, idleTimeout, defaultSnapshotEntryThresholdBytes, defaultSnapshotTotalBudgetBytes)
}

func (s *Server) downloadAndExtractSessionStateTar(ctx context.Context, downloadPath, token string, idleTimeout time.Duration, entryThreshold, totalBudget int64) error {
	path, err := s.downloadSnapshotArtifactToTemp(ctx, downloadPath, token, idleTimeout, "sam-session-restore-home-*.tar", totalBudget)
	if err != nil {
		return err
	}
	defer os.Remove(path)
	// Security boundary: validate the complete immutable temp archive before the
	// first filesystem mutation. The validator rejects absolute/traversing and
	// duplicate paths, links, special entries, file/child conflicts, excluded
	// credential paths, and entries outside the configured size budgets.
	if _, err := validateSnapshotHomeTar(path, entryThreshold, totalBudget); err != nil {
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
	destinations := map[string]string{"": home}
	for _, candidate := range candidates {
		if candidate.path != "" {
			destinations[candidate.logicalName] = candidate.path
		}
	}
	file, err := os.Open(path)
	if err != nil {
		return err
	}
	defer file.Close()
	tr := tar.NewReader(file)
	for {
		header, err := tr.Next()
		if err == io.EOF {
			return nil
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
		if relativeName == "." {
			continue
		}
		if err := ensureSafeLocalSnapshotDestination(destination); err != nil {
			return err
		}
		target := filepath.Join(destination, filepath.FromSlash(relativeName))
		if err := rejectSymlinkPath(destination, target); err != nil {
			return err
		}
		if header.FileInfo().IsDir() {
			if err := os.MkdirAll(target, header.FileInfo().Mode().Perm()); err != nil { // NOSONAR gosecurity:S6096 -- the full archive and this root-confined, non-symlink target are validated above
				return err
			}
			continue
		}
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil { // NOSONAR gosecurity:S6096 -- target passed archive validation, root confinement, and symlink rejection above
			return err
		}
		f, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, header.FileInfo().Mode().Perm()) // NOSONAR gosecurity:S6096 -- target passed archive validation, root confinement, and symlink rejection above
		if err != nil {
			return err
		}
		_, copyErr := io.Copy(f, tr)
		closeErr := f.Close()
		if copyErr != nil {
			return copyErr
		}
		if closeErr != nil {
			return closeErr
		}
	}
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
