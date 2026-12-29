package server

import (
	"errors"
	"fmt"
	"path/filepath"
	"strings"
)

// parseRemoteBranches parses the output of `git branch -r --format='%(refname:short)'`
// and returns deduplicated, sorted branch names with the origin/ prefix stripped.
func parseRemoteBranches(output string) []GitBranchInfo {
	seen := make(map[string]bool)
	var branches []GitBranchInfo

	for _, line := range strings.Split(output, "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}

		// Strip origin/ prefix
		name := strings.TrimPrefix(line, "origin/")

		// Skip HEAD pointer (e.g., "origin/HEAD -> origin/main")
		if strings.HasPrefix(name, "HEAD") {
			continue
		}

		if !seen[name] {
			seen[name] = true
			branches = append(branches, GitBranchInfo{Name: name})
		}
	}

	return branches
}

// ---------- Helpers ----------

// errPathTraversal marks a path with a ".." component.
var errPathTraversal = errors.New("path traversal is not allowed")

// sanitizeFilePath validates that a file path is safe for use in git/file commands.
// Rejects path traversal and null bytes. Absolute paths are allowed because
// the user owns the container and should be able to view any file in it.
func sanitizeFilePath(path string) error {
	if path == "" {
		return fmt.Errorf("file path is empty")
	}

	if strings.ContainsRune(path, 0) {
		return fmt.Errorf("file path contains null byte")
	}

	// Check for path traversal
	cleaned := filepath.Clean(path)
	if strings.HasPrefix(cleaned, "..") {
		return errPathTraversal
	}

	// Also reject any component that is ".."
	for _, part := range strings.Split(cleaned, string(filepath.Separator)) {
		if part == ".." {
			return errPathTraversal
		}
	}

	return nil
}

// sanitizeGitRef validates that a git ref string is safe (no shell metacharacters).
func sanitizeGitRef(ref string) error {
	if ref == "" {
		return fmt.Errorf("git ref is empty")
	}
	if strings.ContainsRune(ref, 0) {
		return fmt.Errorf("git ref contains null byte")
	}
	// git show reads an argument starting with "-" as an option. No ref name or revision
	// starts with one (git check-ref-format refuses it).
	if strings.HasPrefix(ref, "-") {
		return fmt.Errorf("git ref starts with -")
	}
	// Allow alphanumeric, -, _, /, ., ~ (standard git ref chars)
	for _, r := range ref {
		if !isValidRefChar(r) {
			return fmt.Errorf("invalid character in git ref: %c", r)
		}
	}
	return nil
}

func isValidRefChar(r rune) bool {
	if r >= 'a' && r <= 'z' {
		return true
	}
	if r >= 'A' && r <= 'Z' {
		return true
	}
	if r >= '0' && r <= '9' {
		return true
	}
	switch r {
	case '-', '_', '/', '.', '~', '^':
		return true
	}
	return false
}

// parseGitStatusPorcelain parses the output of `git status --porcelain=v1`
// into staged, unstaged, and untracked file lists.
//
// Porcelain v1 format: XY <path> (or XY <old> -> <new> for renames)
// X = index (staged) status, Y = worktree (unstaged) status.
// "??" = untracked, "!!" = ignored (skipped).
func parseGitStatusPorcelain(output string) (staged, unstaged, untracked []GitFileStatus) {
	staged = []GitFileStatus{}
	unstaged = []GitFileStatus{}
	untracked = []GitFileStatus{}

	lines := strings.Split(output, "\n")
	for _, line := range lines {
		if len(line) < 3 {
			continue
		}

		indexStatus := line[0]
		worktreeStatus := line[1]
		rest := line[3:] // skip "XY "

		// Handle renames: "old -> new"
		var filePath, oldPath string
		if arrowIdx := strings.Index(rest, " -> "); arrowIdx >= 0 {
			oldPath = strings.TrimSpace(rest[:arrowIdx])
			filePath = strings.TrimSpace(rest[arrowIdx+4:])
		} else {
			filePath = strings.TrimSpace(rest)
		}

		if filePath == "" {
			continue
		}

		// Untracked
		if indexStatus == '?' && worktreeStatus == '?' {
			untracked = append(untracked, GitFileStatus{
				Path:   filePath,
				Status: "??",
			})
			continue
		}

		// Ignored
		if indexStatus == '!' && worktreeStatus == '!' {
			continue
		}

		// Staged changes (index status is not space and not '?')
		if indexStatus != ' ' && indexStatus != '?' {
			fs := GitFileStatus{
				Path:   filePath,
				Status: string(indexStatus),
			}
			if oldPath != "" {
				fs.OldPath = oldPath
			}
			staged = append(staged, fs)
		}

		// Unstaged changes (worktree status is not space and not '?')
		if worktreeStatus != ' ' && worktreeStatus != '?' {
			unstaged = append(unstaged, GitFileStatus{
				Path:   filePath,
				Status: string(worktreeStatus),
			})
		}
	}

	return staged, unstaged, untracked
}

// formatAsAdditions converts file content into a unified diff format where all lines are additions.
// Used for untracked files where `git diff` returns empty.
func formatAsAdditions(filePath, content string) string {
	var b strings.Builder
	b.WriteString(fmt.Sprintf("--- /dev/null\n+++ b/%s\n", filePath))

	lines := strings.Split(content, "\n")
	// Remove trailing empty line from Split
	if len(lines) > 0 && lines[len(lines)-1] == "" {
		lines = lines[:len(lines)-1]
	}

	b.WriteString(fmt.Sprintf("@@ -0,0 +1,%d @@\n", len(lines)))
	for _, line := range lines {
		b.WriteString("+" + line + "\n")
	}

	return b.String()
}
