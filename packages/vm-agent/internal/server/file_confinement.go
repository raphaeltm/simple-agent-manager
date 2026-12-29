package server

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"path/filepath"
	"strings"
)

// Working-tree confinement for the file and git endpoints (idea 01M59MYE4GY91BWTE8TZF1ZB5D).
//
// A teammate a chat is shared with reads the workspace through the control plane, which asks
// for ?confine=workdir. Every path is then relative to the repository working tree, every
// symlink in it is resolved inside the workspace, and the real path must stay inside the
// working tree and outside any .git directory. The response carries pathConfinementHeader;
// the control plane returns nothing to a teammate without it, so an agent that predates this
// code fails closed. The owner's requests carry no confine parameter and are unchanged.
const (
	pathConfinementParam   = "confine"
	pathConfinementWorkDir = "workdir"
	pathConfinementHeader  = "X-SAM-Path-Confinement"
)

// errPathOutsideWorkTree marks a path that is not available under confinement: outside the
// working tree, inside a .git directory, or unresolvable. It answers as not found.
var errPathOutsideWorkTree = errors.New("path is outside the repository working tree")

// requestedConfinement reports whether the request asks for working-tree confinement and, if
// so, marks the response as enforcing it. An unknown value is refused rather than ignored.
func requestedConfinement(w http.ResponseWriter, r *http.Request) (bool, error) {
	switch r.URL.Query().Get(pathConfinementParam) {
	case "":
		return false, nil
	case pathConfinementWorkDir:
		w.Header().Set(pathConfinementHeader, pathConfinementWorkDir)
		return true, nil
	default:
		return false, fmt.Errorf("unsupported %s value", pathConfinementParam)
	}
}

// sanitizeConfinedPath accepts only a relative path: no absolute or home-relative path, no
// traversal, no line breaks (resolution output is read line by line). The result starts with
// "./" so no command reads it as an option.
func sanitizeConfinedPath(path string) (string, error) {
	if err := sanitizeFilePath(path); err != nil {
		if errors.Is(err, errPathTraversal) {
			return "", errPathOutsideWorkTree
		}
		return "", err
	}
	if strings.HasPrefix(path, "/") || strings.HasPrefix(path, "~") {
		return "", errPathOutsideWorkTree
	}
	if strings.ContainsAny(path, "\r\n") {
		return "", fmt.Errorf("file path contains a line break")
	}
	cleaned := filepath.Clean(path)
	if cleaned == "." {
		return ".", nil
	}
	return "./" + cleaned, nil
}

// confinedWorkDir returns the directory a confined request reads from: the working tree SAM
// assigned to the workspace, and only while the workspace still resolves it to itself.
//
// The workspace's user owns the folders that path is made of, so the root is held to the
// assignment, which SAM writes itself: the slot's environment on a Mac (/opt/sam/chats/<n>/work),
// /workspaces/<repo> in a devcontainer, /workspaces/work on a Linux machine of one's own, the
// Instant container's environment. None of those layouts has a link in it. A root that resolves
// anywhere else when the check runs is refused, whichever folder of the path was replaced; see
// resolveConfinedPath for what this does not cover. A worktree is the workspace's own choice of
// directory, so it is not available under confinement; the control plane never asks for one.
func (s *Server) confinedWorkDir(ctx context.Context, containerID, user, assigned, worktree string) (string, error) {
	if worktree != "" {
		return "", fmt.Errorf("%w: no worktree under confinement", errPathOutsideWorkTree)
	}
	ctx, cancel := context.WithTimeout(ctx, s.config.GitExecTimeout)
	defer cancel()
	out, _, err := s.execInContainer(ctx, containerID, user, assigned, "realpath", ".")
	if err != nil {
		slog.Warn("files: confined request refused: working tree could not be resolved",
			"containerId", containerID, "assigned", assigned, "error", err, "action", "rejected")
		return "", fmt.Errorf("%w: resolve working tree: %w", errPathOutsideWorkTree, err)
	}
	resolved := strings.TrimSuffix(out, "\n")
	if err := confineAssignedRoot(assigned, resolved); err != nil {
		logRootMismatch(containerID, assigned, resolved)
		return "", err
	}
	return assigned, nil
}

// logRootMismatch records a working tree that resolves somewhere other than its assignment.
func logRootMismatch(containerID, assigned, resolved string) {
	slog.Warn("files: confined request refused: working tree resolves outside its assignment",
		"containerId", containerID, "assigned", assigned, "resolved", resolved, "action", "rejected")
}

// confineAssignedRoot accepts a resolved working tree only when it is the assigned one.
func confineAssignedRoot(assigned, resolved string) error {
	if !filepath.IsAbs(assigned) || filepath.Clean(resolved) != filepath.Clean(assigned) {
		return errPathOutsideWorkTree
	}
	return nil
}

// confinedGitOptions go before a confined git command's subcommand. Git takes its working tree
// from core.worktree and finds its repository by searching upwards, both of which the workspace
// controls, so a confined command names the repository and the working tree of the assigned
// directory itself, and runs no file-system monitor the repository configures. What .git holds
// is still the workspace's own.
func confinedGitOptions(confined bool) []string {
	if !confined {
		return nil
	}
	return []string{"--git-dir=.git", "--work-tree=.", "-c", "core.fsmonitor=false"}
}

// confinedDiffOptions go after a confined "git diff": no external diff or text conversion the
// repository configures.
func confinedDiffOptions(confined bool) []string {
	if !confined {
		return nil
	}
	return []string{"--no-ext-diff", "--no-textconv"}
}

// confinedGitPath is the path git commands receive under confinement: relative and cleaned,
// so git reads it from the working tree root.
func confinedGitPath(path string) (string, error) {
	confined, err := sanitizeConfinedPath(path)
	if err != nil {
		return "", err
	}
	return strings.TrimPrefix(confined, "./"), nil
}

// resolveConfinedPath resolves every symlink in path, inside the workspace and as its user,
// and returns the real path when it is the working tree or inside it. The caller reads the
// returned path, not the requested one.
//
// What confinement is: it limits what a teammate's request can name, and it refuses links, a
// replaced working tree and a redirected git working tree that are in place when it checks. It
// is not a boundary against code running in the workspace, on any runtime. That code runs as the
// same user as the files and the tools that enforce this: it can copy or hardlink any file it
// can read into the working tree, change a path between this check and the read (they are
// separate commands), make git print what it likes through the repository's filters, or
// interfere with the tools and the agent themselves. A teammate is only as safe as the code in
// the workspace, which the share dialog says.
func (s *Server) resolveConfinedPath(ctx context.Context, containerID, user, workDir, path string) (string, error) {
	confined, err := sanitizeConfinedPath(path)
	if err != nil {
		return "", err
	}
	// One exec resolves both, as the workspace sees them: "." is the working tree itself.
	out, _, err := s.execInContainer(ctx, containerID, user, workDir, "realpath", ".", confined)
	if err != nil {
		// A missing component, or no realpath in the image: nothing can be read either way.
		return "", fmt.Errorf("%w: resolve path: %v", errPathOutsideWorkTree, err)
	}
	lines := strings.Split(strings.TrimSuffix(out, "\n"), "\n")
	if len(lines) != 2 {
		// A resolved path containing a line break could forge the second line.
		return "", errPathOutsideWorkTree
	}
	// The working tree is checked again here, in the same command as the path.
	if err := confineAssignedRoot(workDir, lines[0]); err != nil {
		logRootMismatch(containerID, workDir, lines[0])
		return "", err
	}
	return confineResolvedPath(lines[0], lines[1])
}

// confineResolvedPath checks a resolved target against the resolved working tree.
func confineResolvedPath(root, target string) (string, error) {
	if !filepath.IsAbs(root) || !filepath.IsAbs(target) {
		return "", fmt.Errorf("%w: unexpected resolution output", errPathOutsideWorkTree)
	}
	root = filepath.Clean(root)
	target = filepath.Clean(target)
	// A working tree at the filesystem root would confine nothing.
	if root == string(filepath.Separator) {
		return "", errPathOutsideWorkTree
	}
	if target != root && !strings.HasPrefix(target, root+string(filepath.Separator)) {
		return "", errPathOutsideWorkTree
	}
	// No .git directory, the repository's or a nested one's: they hold remotes and
	// credentials, not working files.
	rel := strings.TrimPrefix(strings.TrimPrefix(target, root), string(filepath.Separator))
	for _, part := range strings.Split(rel, string(filepath.Separator)) {
		if part == ".git" {
			return "", errPathOutsideWorkTree
		}
	}
	return target, nil
}

// writePathError answers a path parameter that failed validation. Under confinement a
// traversal answers as not found, like every other way out of the working tree.
func writePathError(w http.ResponseWriter, err error, confined bool) {
	if confined && errors.Is(err, errPathTraversal) {
		err = errPathOutsideWorkTree
	}
	writeConfinementError(w, err)
}

// writeConfinementError answers a refused confined path. A malformed path is a bad request;
// anything else reads as not found, so a teammate learns nothing about what exists beyond the
// working tree.
func writeConfinementError(w http.ResponseWriter, err error) {
	if errors.Is(err, errPathOutsideWorkTree) {
		writeError(w, http.StatusNotFound, "file not found")
		return
	}
	writeError(w, http.StatusBadRequest, err.Error())
}
