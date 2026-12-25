package server

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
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
	skipAttachments := false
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
		if relativeName == "." || (skipAttachments && logicalName == snapshotRootAttachments) {
			continue
		}
		if err := ensureSafeLocalSnapshotDestination(destination); err != nil {
			if logicalName == snapshotRootAttachments {
				// Attached files are optional. They must not cost the user the conversation.
				slog.Warn("Restoring attached files failed; continuing without them", "destination", destination, "error", err)
				skipAttachments = true
				continue
			}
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
