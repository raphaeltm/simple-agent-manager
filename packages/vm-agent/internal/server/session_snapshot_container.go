package server

import (
	"archive/tar"
	"bytes"
	"context"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

func (s *Server) resolveContainerSnapshotArchiveRoots(ctx context.Context, target *containerSnapshotTarget) ([]snapshotArchiveRoot, error) {
	homeOutput, err := s.runSnapshotWorkspaceCommand(ctx, target, nil, "printenv", "HOME")
	if err != nil {
		return nil, fmt.Errorf("resolve container HOME: %w", err)
	}
	home := filepath.Clean(strings.TrimSpace(string(homeOutput)))
	if !filepath.IsAbs(home) || home == string(filepath.Separator) {
		return nil, fmt.Errorf("unsafe container HOME %q", home)
	}
	envValues := make(map[string]string)
	for _, key := range []string{"CODEX_HOME", "CLAUDE_CONFIG_DIR", "XDG_DATA_HOME"} {
		output, envErr := s.runSnapshotWorkspaceCommand(ctx, target, nil, "printenv", key)
		if envErr == nil {
			envValues[key] = strings.TrimSpace(string(output))
		}
	}
	candidates, relocated, err := snapshotRootsBesideHome(home, func(key string) string { return envValues[key] })
	if err != nil {
		return nil, err
	}
	var externalRoots []snapshotArchiveRoot
	for _, candidate := range candidates {
		kind, statErr := s.runSnapshotWorkspaceCommand(ctx, target, nil, "stat", "-c", "%F", "--", candidate.path)
		if statErr != nil {
			// An unused harness commonly has no state root. Only roots present in the
			// runtime are included; the active harness root necessarily exists after
			// it has produced a resumable session.
			continue
		}
		if strings.TrimSpace(string(kind)) != "directory" {
			if candidate.logicalName == snapshotRootAttachments {
				continue // Attached files are optional.
			}
			return nil, fmt.Errorf("container %s snapshot state root is not a directory", candidate.logicalName)
		}
		externalRoots = append(externalRoots, candidate)
	}
	return append(externalRoots, snapshotArchiveRoot{path: home, relocated: relocated}), nil
}

func (s *Server) writeHostSnapshotArtifactToContainer(ctx context.Context, target *containerSnapshotTarget, hostPath, containerPath string) error {
	file, err := os.Open(hostPath)
	if err != nil {
		return err
	}
	defer file.Close()
	cmd, err := s.workspaceExecCommand(ctx, target.containerID, target.user, target.workDir, "tee", "--", containerPath)
	if err != nil {
		return err
	}
	cmd.Stdin = file
	cmd.Stdout = io.Discard
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("copy snapshot artifact into container: %w: %s", err, strings.TrimSpace(stderr.String()))
	}
	return nil
}

func (s *Server) downloadSnapshotArtifactToTemp(ctx context.Context, downloadPath, token string, idleTimeout time.Duration, pattern string, maxBytes int64) (string, error) {
	res, err := s.snapshotDownload(ctx, downloadPath, token)
	if err != nil {
		return "", err
	}
	defer res.Body.Close()
	if res.ContentLength > maxBytes && maxBytes > 0 {
		return "", fmt.Errorf("snapshot artifact exceeds restore budget")
	}
	file, err := os.CreateTemp("", pattern)
	if err != nil {
		return "", err
	}
	path := file.Name()
	reader := io.Reader(newIdleReader(res.Body, idleTimeout))
	if maxBytes > 0 {
		reader = io.LimitReader(reader, maxBytes+1)
	}
	written, copyErr := io.Copy(file, reader)
	closeErr := file.Close()
	if copyErr != nil || closeErr != nil || (maxBytes > 0 && written > maxBytes) {
		_ = os.Remove(path)
		if copyErr != nil {
			return "", copyErr
		}
		if closeErr != nil {
			return "", closeErr
		}
		return "", fmt.Errorf("snapshot artifact exceeds restore budget")
	}
	return path, nil
}

func validateSnapshotHomeTar(path string, entryThreshold, totalBudget int64) ([]string, error) {
	reader, closeArchive, err := openSnapshotHomeArchive(path)
	if err != nil {
		return nil, err
	}
	defer closeArchive()
	var names []string
	var total int64
	seen := make(map[string]byte)
	requiredDirectories := make(map[string]bool)
	for {
		header, err := reader.Next()
		if err == io.EOF {
			return names, nil
		}
		if err != nil {
			return nil, err
		}
		name := filepath.ToSlash(filepath.Clean(header.Name))
		if name == "." || name == ".." || filepath.IsAbs(name) || strings.HasPrefix(name, "../") {
			return nil, fmt.Errorf("snapshot HOME archive contains unsafe path")
		}
		logicalName, relativeName, external, locationErr := snapshotArchiveLocation(name)
		if locationErr != nil {
			return nil, locationErr
		}
		if (!external && shouldExcludeHomePath(name)) || (external && relativeName != "." && shouldExcludeSnapshotRootPath(logicalName, relativeName)) {
			return nil, fmt.Errorf("snapshot HOME archive contains excluded path %q", name)
		}
		if header.Typeflag != tar.TypeDir && header.Typeflag != tar.TypeReg && header.Typeflag != tar.TypeRegA {
			return nil, fmt.Errorf("snapshot HOME archive contains unsupported entry %q", name)
		}
		if _, duplicate := seen[name]; duplicate {
			return nil, fmt.Errorf("snapshot HOME archive contains duplicate entry %q", name)
		}
		for parent := filepath.ToSlash(filepath.Dir(name)); parent != "." && parent != "/"; parent = filepath.ToSlash(filepath.Dir(parent)) {
			if parentKind, exists := seen[parent]; exists && (parentKind == tar.TypeReg || parentKind == tar.TypeRegA) {
				return nil, fmt.Errorf("snapshot HOME archive entry %q descends through regular file %q", name, parent)
			}
			requiredDirectories[parent] = true
		}
		if (header.Typeflag == tar.TypeReg || header.Typeflag == tar.TypeRegA) && requiredDirectories[name] {
			return nil, fmt.Errorf("snapshot HOME archive regular file %q conflicts with child entries", name)
		}
		if header.Size < 0 || (entryThreshold > 0 && header.Size > entryThreshold) {
			return nil, fmt.Errorf("snapshot HOME entry exceeds restore threshold")
		}
		total += header.Size
		if totalBudget > 0 && total > totalBudget {
			return nil, fmt.Errorf("snapshot HOME contents exceed restore budget")
		}
		seen[name] = header.Typeflag
		names = append(names, name)
		if len(names) > defaultSnapshotMaxArchiveEntries {
			return nil, fmt.Errorf("snapshot HOME archive exceeds entry limit")
		}
	}
}

func snapshotArchiveLocation(name string) (logicalName, relativeName string, external bool, err error) {
	if name != snapshotExternalRootsPrefix && !strings.HasPrefix(name, snapshotExternalRootsPrefix+"/") {
		return "", name, false, nil
	}
	parts := strings.Split(name, "/")
	if len(parts) < 2 || parts[0] != snapshotExternalRootsPrefix {
		return "", "", false, fmt.Errorf("snapshot HOME archive contains invalid reserved namespace entry %q", name)
	}
	logicalName = parts[1]
	if !slices.Contains(snapshotExternalRootNames, logicalName) {
		return "", "", false, fmt.Errorf("snapshot HOME archive contains unknown external root %q", logicalName)
	}
	relativeName = "."
	if len(parts) > 2 {
		relativeName = strings.Join(parts[2:], "/")
	}
	return logicalName, relativeName, true, nil
}

func snapshotTargetTraversesSymlink(names []string, symlinks []byte) bool {
	for _, raw := range bytes.Split(symlinks, []byte{0}) {
		link := filepath.ToSlash(filepath.Clean(string(raw)))
		if link == "." || link == "" {
			continue
		}
		for _, name := range names {
			if name == link || strings.HasPrefix(name, link+"/") {
				return true
			}
		}
	}
	return false
}

func (s *Server) downloadAndExtractContainerHome(ctx context.Context, target *containerSnapshotTarget, downloadPath, token string, idleTimeout time.Duration, limits snapshotHomeLimits) error {
	path, err := s.downloadSnapshotArtifactToTemp(ctx, downloadPath, token, idleTimeout, "sam-session-restore-home-*.tar", limits.archiveBytes)
	if err != nil {
		return err
	}
	defer os.Remove(path)
	names, err := validateSnapshotHomeTar(path, limits.fileBytes, limits.contentBytes)
	if err != nil {
		return err
	}
	destinations, err := s.resolveContainerSnapshotRestoreDestinations(ctx, target)
	if err != nil {
		return err
	}
	for _, logicalName := range append([]string{""}, snapshotExternalRootNames...) {
		subset := snapshotArchiveSubsetNames(names, logicalName)
		if len(subset) == 0 {
			continue
		}
		destination, exists := destinations[logicalName]
		if !exists {
			return fmt.Errorf("restored runtime does not define %s state destination", logicalName)
		}
		err := s.extractContainerSnapshotSubset(ctx, target, destination, path, logicalName, subset)
		if err != nil && logicalName == snapshotRootAttachments && ctx.Err() == nil {
			// Attached files are optional. They must not cost the user the conversation.
			slog.Warn("Restoring attached files failed; continuing without them", "destination", destination, "error", err)
			continue
		}
		if err != nil {
			return err
		}
	}
	return nil
}

func (s *Server) resolveContainerSnapshotRestoreDestinations(ctx context.Context, target *containerSnapshotTarget) (map[string]string, error) {
	homeOutput, err := s.runSnapshotWorkspaceCommand(ctx, target, nil, "printenv", "HOME")
	if err != nil {
		return nil, fmt.Errorf("resolve restored container HOME: %w", err)
	}
	home := filepath.Clean(strings.TrimSpace(string(homeOutput)))
	if !filepath.IsAbs(home) || home == string(filepath.Separator) {
		return nil, fmt.Errorf("unsafe restored container HOME %q", home)
	}
	envValues := make(map[string]string)
	for _, key := range []string{"CODEX_HOME", "CLAUDE_CONFIG_DIR", "XDG_DATA_HOME"} {
		output, envErr := s.runSnapshotWorkspaceCommand(ctx, target, nil, "printenv", key)
		if envErr == nil {
			envValues[key] = strings.TrimSpace(string(output))
		}
	}
	candidates, err := externalSnapshotRootCandidates(home, func(key string) string { return envValues[key] })
	if err != nil {
		return nil, err
	}
	destinations := map[string]string{"": home, snapshotRootAttachments: snapshotAttachmentsDir}
	for _, candidate := range candidates {
		if candidate.path != "" {
			destinations[candidate.logicalName] = candidate.path
		}
	}
	return destinations, nil
}

// snapshotArchiveSubsetNames returns the paths of one root, relative to it.
func snapshotArchiveSubsetNames(names []string, logicalName string) []string {
	var subset []string
	for _, name := range names {
		// validateSnapshotHomeTar already rejected names this cannot place.
		rootName, relativeName, _, err := snapshotArchiveLocation(name)
		if err == nil && rootName == logicalName && relativeName != "." {
			subset = append(subset, relativeName)
		}
	}
	return subset
}

// writeSnapshotArchiveSubset writes one root's entries as a plain tar with root-relative names.
func writeSnapshotArchiveSubset(dst io.Writer, sourcePath, logicalName string) error {
	reader, closeArchive, err := openSnapshotHomeArchive(sourcePath)
	if err != nil {
		return err
	}
	defer closeArchive()
	writer := tar.NewWriter(dst)
	for {
		header, err := reader.Next()
		if err == io.EOF {
			return writer.Close()
		}
		if err != nil {
			return err
		}
		rootName, relativeName, _, err := snapshotArchiveLocation(filepath.ToSlash(filepath.Clean(header.Name)))
		if err != nil {
			return err
		}
		if rootName != logicalName || relativeName == "." {
			continue
		}
		copyHeader := *header
		copyHeader.Name = relativeName
		copyHeader.Linkname = ""
		if err := writer.WriteHeader(&copyHeader); err != nil {
			return err
		}
		if header.Typeflag == tar.TypeReg || header.Typeflag == tar.TypeRegA {
			if _, err := io.Copy(writer, reader); err != nil {
				return err
			}
		}
	}
}

func (s *Server) extractContainerSnapshotSubset(ctx context.Context, target *containerSnapshotTarget, destination, archivePath, logicalName string, names []string) error {
	if err := s.ensureSafeContainerSnapshotDestination(ctx, target, destination); err != nil {
		return err
	}
	symlinks, err := s.runSnapshotWorkspaceCommandBounded(ctx, target, defaultSnapshotInventoryMaxBytes, nil, "find", destination, "-xdev", "-type", "l", "-printf", "%P\\0")
	if err != nil {
		return fmt.Errorf("inspect restored container snapshot destination symlinks: %w", err)
	}
	if snapshotTargetTraversesSymlink(names, symlinks) {
		return fmt.Errorf("snapshot target traverses an existing symlink")
	}
	cmd, err := s.workspaceExecCommand(ctx, target.containerID, target.user, target.workDir,
		"tar", "--no-same-owner", "--no-same-permissions", "-C", destination, "-xf", "-")
	if err != nil {
		return err
	}
	// Stream the entries instead of staging a second, uncompressed copy on disk.
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return err
	}
	stderr := newTailBuffer(snapshotCommandStderrBytes)
	cmd.Stderr = stderr
	if err := cmd.Start(); err != nil {
		return err
	}
	writeErr := writeSnapshotArchiveSubset(stdin, archivePath, logicalName)
	_ = stdin.Close()
	if err := cmd.Wait(); err != nil {
		return fmt.Errorf("extract restored container snapshot state: %w: %s", err, strings.TrimSpace(stderr.String()))
	}
	return writeErr
}

func (s *Server) ensureSafeContainerSnapshotDestination(ctx context.Context, target *containerSnapshotTarget, destination string) error {
	if !filepath.IsAbs(destination) || filepath.Clean(destination) == string(filepath.Separator) {
		return fmt.Errorf("unsafe container snapshot destination %q", destination)
	}
	if err := s.rejectContainerSnapshotDestinationSymlinks(ctx, target, destination); err != nil {
		return err
	}
	if _, err := s.runSnapshotWorkspaceCommand(ctx, target, nil, "mkdir", "-p", "--", destination); err != nil {
		return fmt.Errorf("create restored container snapshot destination: %w", err)
	}
	return s.rejectContainerSnapshotDestinationSymlinks(ctx, target, destination)
}

func (s *Server) rejectContainerSnapshotDestinationSymlinks(ctx context.Context, target *containerSnapshotTarget, destination string) error {
	current := string(filepath.Separator)
	for _, part := range strings.Split(strings.TrimPrefix(filepath.Clean(destination), string(filepath.Separator)), string(filepath.Separator)) {
		if part == "" {
			continue
		}
		current = filepath.Join(current, part)
		kind, err := s.runSnapshotWorkspaceCommand(ctx, target, nil, "stat", "-c", "%F", "--", current)
		if err != nil {
			return nil
		}
		kindText := strings.TrimSpace(string(kind))
		if kindText == "symbolic link" {
			return fmt.Errorf("container snapshot destination traverses symlink: %s", current)
		}
		if kindText != "directory" {
			return fmt.Errorf("container snapshot destination traverses non-directory: %s", current)
		}
	}
	return nil
}
