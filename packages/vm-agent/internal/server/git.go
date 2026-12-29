package server

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"slices"
	"strings"
)

// Sentinels for the two ways resolveContainerForWorkspace fails because the workspace
// itself is gone rather than because the caller did something wrong. They let callers
// classify with errors.Is instead of matching on message text; the wrapped messages are
// unchanged, so operator-facing error strings and HTTP responses are byte-identical.
var (
	errWorkspaceRuntimeNotFound = errors.New("workspace not found")
	errWorkspaceNotRunning      = errors.New("workspace is not running/recovery")
)

// workspaceStatusStopped is the only non-running status that means "this workspace was
// deliberately torn down". It is set solely by StopAllWorkspacesAndSessions. The other
// non-running statuses — "creating" (including a restart of a previously running
// workspace) and "error" (a provisioning attempt that never reached running) — are NOT
// teardown, so callers classifying failures must distinguish them rather than treating
// every errWorkspaceNotRunning alike.
const workspaceStatusStopped = "stopped"

// workspaceNotRunningError carries the status alongside errWorkspaceNotRunning so callers
// can branch on which non-running status was observed. errors.Is still reports it as
// errWorkspaceNotRunning for callers that only care about the class.
type workspaceNotRunningError struct {
	status string
}

func (e *workspaceNotRunningError) Error() string {
	return fmt.Sprintf("%s (status: %s)", errWorkspaceNotRunning.Error(), e.status)
}

func (e *workspaceNotRunningError) Is(target error) bool {
	return target == errWorkspaceNotRunning
}

// ---------- Response types ----------

// GitFileStatus represents a single file in git status output.
type GitFileStatus struct {
	Path    string `json:"path"`
	Status  string `json:"status"`            // "M", "A", "D", "R", "??" etc.
	OldPath string `json:"oldPath,omitempty"` // populated for renames
}

// GitStatusResponse groups files by their git staging state.
type GitStatusResponse struct {
	Staged    []GitFileStatus `json:"staged"`
	Unstaged  []GitFileStatus `json:"unstaged"`
	Untracked []GitFileStatus `json:"untracked"`
}

// GitDiffResponse contains a unified diff for a single file.
type GitDiffResponse struct {
	Diff     string `json:"diff"`
	FilePath string `json:"filePath"`
}

// GitFileResponse contains the full content of a single file.
type GitFileResponse struct {
	Content  string `json:"content"`
	FilePath string `json:"filePath"`
}

// ---------- Handlers ----------

// handleGitStatus returns the git status for a workspace, grouped by staged/unstaged/untracked.
// GET /workspaces/{workspaceId}/git/status
func (s *Server) handleGitStatus(w http.ResponseWriter, r *http.Request) {
	workspaceID := r.PathValue("workspaceId")
	if workspaceID == "" {
		writeError(w, http.StatusBadRequest, "workspaceId is required")
		return
	}

	if !s.requireWorkspaceRequestAuth(w, r, workspaceID) {
		return
	}
	// Git status reports paths in the working tree only, once the working tree is git's own.
	confined, err := requestedConfinement(w, r)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}

	containerID, workDir, user, ok := s.resolveRequestWorktree(w, r, workspaceID)
	if !ok {
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), s.config.GitExecTimeout)
	defer cancel()

	if confined {
		if err := s.confineGitRepository(ctx, containerID, user, workDir); err != nil {
			writeConfinementError(w, err)
			return
		}
	}
	args := slices.Concat([]string{"git"}, confinedGitOptions(confined), []string{"status", "--porcelain=v1"}, confinedStatusOptions(confined))
	stdout, _, err := s.execInContainer(ctx, containerID, user, workDir, args...)
	if err != nil {
		writeError(w, http.StatusInternalServerError, fmt.Sprintf("git status failed: %v", err))
		return
	}

	staged, unstaged, untracked := parseGitStatusPorcelain(stdout)
	writeJSON(w, http.StatusOK, GitStatusResponse{
		Staged:    staged,
		Unstaged:  unstaged,
		Untracked: untracked,
	})
}

// handleGitDiff returns the unified diff for a single file.
// GET /workspaces/{workspaceId}/git/diff?path=...&staged=true|false
func (s *Server) handleGitDiff(w http.ResponseWriter, r *http.Request) {
	workspaceID, filePath, confined, ok := s.authorizeFileRead(w, r)
	if !ok {
		return
	}
	// Git reads a confined path from the working tree root; it never leaves the repository.
	// --literal-pathspecs makes git read the path as a name: a path starting with ":" is
	// otherwise pathspec magic (":x" diffs "x", ":(exclude)x" diffs everything else).
	diffPath := filePath
	if confined {
		var err error
		if diffPath, err = confinedGitPath(filePath); err != nil {
			writeConfinementError(w, err)
			return
		}
	}

	staged := r.URL.Query().Get("staged") == "true"

	containerID, workDir, user, ok := s.resolveRequestWorktree(w, r, workspaceID)
	if !ok {
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), s.config.GitExecTimeout)
	defer cancel()

	if confined {
		if err := s.confineGitRepository(ctx, containerID, user, workDir); err != nil {
			writeConfinementError(w, err)
			return
		}
	}
	var err error
	var diff string
	args := slices.Concat([]string{"git", "--literal-pathspecs"}, confinedGitOptions(confined), []string{"diff"}, confinedDiffOptions(confined))
	if staged {
		args = append(args, "--cached")
	}
	diff, _, err = s.execInContainer(ctx, containerID, user, workDir, append(args, "--", diffPath)...)
	if err != nil {
		writeError(w, http.StatusInternalServerError, fmt.Sprintf("git diff failed: %v", err))
		return
	}

	// For untracked files, git diff returns empty. Show file content as all-additions.
	if diff == "" {
		readPath, pathErr := s.resolveReadPath(ctx, containerID, user, workDir, filePath, confined)
		if pathErr != nil {
			writeConfinementError(w, pathErr)
			return
		}
		content, _, catErr := s.execInContainer(ctx, containerID, user, workDir, "cat", "--", readPath)
		if catErr == nil && content != "" {
			diff = formatAsAdditions(filePath, content)
		}
	}

	writeJSON(w, http.StatusOK, GitDiffResponse{
		Diff:     diff,
		FilePath: filePath,
	})
}

// handleGitFile returns the full content of a single file.
// GET /workspaces/{workspaceId}/git/file?path=...&ref=HEAD
func (s *Server) handleGitFile(w http.ResponseWriter, r *http.Request) {
	workspaceID, filePath, confined, ok := s.authorizeFileRead(w, r)
	if !ok {
		return
	}

	ref := r.URL.Query().Get("ref")

	containerID, workDir, user, ok := s.resolveRequestWorktree(w, r, workspaceID)
	if !ok {
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), s.config.GitExecTimeout)
	defer cancel()

	var err error
	var content string
	if ref != "" {
		// Sanitize ref to prevent command injection via git show argument
		if err := sanitizeGitRef(ref); err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		showPath := filePath
		if confined {
			// git show reads committed objects only, so a relative path is all it needs.
			if showPath, err = confinedGitPath(filePath); err != nil {
				writeConfinementError(w, err)
				return
			}
			if err = s.confineGitRepository(ctx, containerID, user, workDir); err != nil {
				writeConfinementError(w, err)
				return
			}
		}
		args := slices.Concat([]string{"git"}, confinedGitOptions(confined), []string{"show", ref + ":" + showPath})
		content, _, err = s.execInContainer(ctx, containerID, user, workDir, args...)
	} else {
		readPath, pathErr := s.resolveReadPath(ctx, containerID, user, workDir, filePath, confined)
		if pathErr != nil {
			writeConfinementError(w, pathErr)
			return
		}
		content, _, err = s.execInContainer(ctx, containerID, user, workDir, "cat", "--", readPath)
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, fmt.Sprintf("failed to read file: %v", err))
		return
	}

	// Enforce max file size
	if len(content) > s.config.GitFileMaxSize {
		writeError(w, http.StatusRequestEntityTooLarge, fmt.Sprintf("file exceeds maximum size of %d bytes", s.config.GitFileMaxSize))
		return
	}

	writeJSON(w, http.StatusOK, GitFileResponse{
		Content:  content,
		FilePath: filePath,
	})
}

// GitBranchListResponse contains remote branches available in the repository.
type GitBranchListResponse struct {
	Branches []GitBranchInfo `json:"branches"`
}

// GitBranchInfo represents a single branch name.
type GitBranchInfo struct {
	Name string `json:"name"`
}

// handleGitBranches returns the list of remote branches available in the workspace repository.
// GET /workspaces/{workspaceId}/git/branches
func (s *Server) handleGitBranches(w http.ResponseWriter, r *http.Request) {
	workspaceID := r.PathValue("workspaceId")
	if workspaceID == "" {
		writeError(w, http.StatusBadRequest, "workspaceId is required")
		return
	}

	if !s.requireWorkspaceRequestAuth(w, r, workspaceID) {
		return
	}

	containerID, workDir, user, ok := s.resolveRequestWorktree(w, r, workspaceID)
	if !ok {
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), s.config.GitExecTimeout)
	defer cancel()

	stdout, _, err := s.execInContainer(ctx, containerID, user, workDir, "git", "branch", "-r", "--format=%(refname:short)")
	if err != nil {
		writeError(w, http.StatusInternalServerError, fmt.Sprintf("git branch failed: %v", err))
		return
	}

	branches := parseRemoteBranches(stdout)
	writeJSON(w, http.StatusOK, GitBranchListResponse{Branches: branches})
}

// resolveContainerForWorkspace looks up the workspace runtime, validates its status,
// and resolves the devcontainer's container ID, work directory, and user.
func (s *Server) resolveContainerForWorkspace(workspaceID string) (containerID, workDir, user string, err error) {
	return s.resolveContainerForWorkspaceContext(context.Background(), workspaceID)
}

// resolveContainerForWorkspaceContext looks up the workspace runtime, validates
// its status, and resolves the devcontainer using the caller's context.
func (s *Server) resolveContainerForWorkspaceContext(ctx context.Context, workspaceID string) (containerID, workDir, user string, err error) {
	if ctx == nil {
		ctx = context.Background()
	}
	runtime, ok := s.getWorkspaceRuntime(workspaceID)
	if !ok {
		return "", "", "", errWorkspaceRuntimeNotFound
	}
	if runtime.Status != "running" && runtime.Status != "recovery" {
		return "", "", "", &workspaceNotRunningError{status: runtime.Status}
	}

	if s.config.IsStandaloneMode() {
		workDir, user = s.resolveStandaloneWorkspaceExecContext(runtime)
		return "", workDir, user, nil
	}

	resolver := s.containerResolverForLabelContext(runtime.ContainerLabelValue)
	if resolver == nil {
		return "", "", "", fmt.Errorf("container mode is not enabled")
	}

	containerID, err = resolver(ctx)
	if err != nil {
		return "", "", "", fmt.Errorf("failed to resolve container: %w", err)
	}
	if !isValidContainerID(containerID) {
		return "", "", "", fmt.Errorf("invalid container ID format: %q", containerID)
	}

	workDir = runtime.ContainerWorkDir
	if workDir == "" {
		workDir = "/workspaces"
	}

	user = strings.TrimSpace(runtime.ContainerUser)
	if user == "" {
		user = strings.TrimSpace(s.config.ContainerUser)
	}

	return containerID, workDir, user, nil
}

func (s *Server) resolveStandaloneWorkspaceExecContext(runtime *WorkspaceRuntime) (workDir, user string) {
	workDir = standaloneWorkspaceWorkDir(runtime, s.config.WorkspaceDir, s.config.ContainerWorkDir)
	user = strings.TrimSpace(runtime.ContainerUser)
	if user == "" {
		user = strings.TrimSpace(s.config.ContainerUser)
	}
	return workDir, user
}

// execInContainer runs a command inside a devcontainer and returns stdout.
// Uses docker exec with optional user and workdir flags.
func (s *Server) execInContainer(ctx context.Context, containerID, user, workDir string, args ...string) (stdout string, stderr string, err error) {
	cmd, err := s.workspaceExecCommand(ctx, containerID, user, workDir, args...)
	if err != nil {
		return "", "", err
	}

	var stdoutBuf, stderrBuf bytes.Buffer
	cmd.Stdout = &stdoutBuf
	cmd.Stderr = &stderrBuf

	if err := cmd.Run(); err != nil {
		stderrStr := strings.TrimSpace(stderrBuf.String())
		if stderrStr != "" {
			slog.Error("Container exec error", "error", err, "stderr", stderrStr)
		}
		return "", stderrStr, fmt.Errorf("command failed: %w", err)
	}

	return stdoutBuf.String(), stderrBuf.String(), nil
}
