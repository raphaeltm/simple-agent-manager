package server

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
)

// Which of the saved folders in HOME exist, and which of them are only reached through a link.

// snapshotScopeStarts turns the probe's output into the paths to list, and names the paths that are
// links or lie behind one. Those are not listed themselves, because a restore could not write
// through the link. The link is listed instead, so the plan decides whether data is lost with it.
func snapshotScopeStarts(paths []string, probe string) (starts, linked []string) {
	links, exists := parseSnapshotProbe(probe)
	for _, rel := range paths {
		if !exists[rel] {
			continue
		}
		start, behindLink := rel, links[rel]
		for parent := filepath.ToSlash(filepath.Dir(rel)); parent != "."; parent = filepath.ToSlash(filepath.Dir(parent)) {
			if links[parent] {
				start, behindLink = parent, true
			}
		}
		if behindLink {
			linked = append(linked, rel)
		}
		if !slices.Contains(starts, start) {
			starts = append(starts, start)
		}
	}
	return starts, linked
}

// snapshotProbePaths returns the given paths and all their parents, parents first.
func snapshotProbePaths(paths []string) []string {
	visit := make(map[string]bool)
	for _, rel := range paths {
		for ; rel != "."; rel = filepath.ToSlash(filepath.Dir(rel)) {
			visit[rel] = true
		}
	}
	return mapKeys(visit)
}

// probeContainerSnapshotPaths reports which of the given HOME paths and their parents exist, each
// marked as a link (l) or not (-). It looks at nothing else in HOME, so an unrelated broken link or
// unreadable folder cannot fail the save. A folder it may not look into is an error: conversations
// could be in it.
func (s *Server) probeContainerSnapshotPaths(ctx context.Context, target *containerSnapshotTarget, home string, paths []string) (string, error) {
	found, err := s.runSnapshotWorkspaceCommand(ctx, target, nil, containerHomeProbeArgs(home, paths)...)
	if err != nil {
		return "", fmt.Errorf("find saved folders in container HOME: %w", err)
	}
	probe := string(found)
	for _, rel := range snapshotPathsBehindLinks(paths, probe) {
		// find does not follow links. What cannot be reached through one is not in use.
		if _, err := s.runSnapshotWorkspaceCommand(ctx, target, nil, "stat", "-L", "-c", "%F", "--", filepath.ToSlash(filepath.Join(home, rel))); err == nil {
			probe += "-" + rel + "\x00"
		}
	}
	return probe, nil
}

func containerHomeProbeArgs(home string, paths []string) []string {
	visit := snapshotProbePaths(paths)
	depth := 1
	args := []string{"find", home, "-mindepth", "1", "-maxdepth", "", "!", "("}
	for index, rel := range visit {
		depth = max(depth, strings.Count(rel, "/")+1)
		if index > 0 {
			args = append(args, "-o")
		}
		args = append(args, "-path", filepath.ToSlash(filepath.Join(home, rel)))
	}
	args[5] = strconv.Itoa(depth)
	return append(args, ")", "-prune", "-o", "-type", "l", "-printf", "l%P\\0", "-o", "-printf", "-%P\\0")
}

// snapshotPathsBehindLinks returns the paths with a parent that the probe reported as a link.
func snapshotPathsBehindLinks(paths []string, probe string) []string {
	links, _ := parseSnapshotProbe(probe)
	return slices.DeleteFunc(slices.Clone(paths), func(path string) bool {
		return !slices.ContainsFunc(snapshotProbePaths([]string{path}), func(parent string) bool {
			return parent != path && links[parent]
		})
	})
}

func parseSnapshotProbe(probe string) (links, exists map[string]bool) {
	links, exists = make(map[string]bool), make(map[string]bool)
	for _, record := range strings.Split(probe, "\x00") {
		if rel, isLink := strings.CutPrefix(record, "l"); isLink {
			links[rel], exists[rel] = true, true
		} else if rel, isOther := strings.CutPrefix(record, "-"); isOther {
			exists[rel] = true
		}
	}
	return links, exists
}

// probeLocalSnapshotPaths reports paths like probeContainerSnapshotPaths.
func probeLocalSnapshotPaths(root string, paths []string) (string, error) {
	var probe strings.Builder
	for _, rel := range snapshotProbePaths(paths) {
		info, err := os.Lstat(filepath.Join(root, rel))
		switch {
		case os.IsNotExist(err), errors.Is(err, syscall.ENOTDIR), errors.Is(err, syscall.ELOOP):
			continue
		case err != nil:
			return "", err
		case info.Mode()&os.ModeSymlink != 0:
			probe.WriteString("l" + rel + "\x00")
		default:
			probe.WriteString("-" + rel + "\x00")
		}
	}
	return probe.String(), nil
}
