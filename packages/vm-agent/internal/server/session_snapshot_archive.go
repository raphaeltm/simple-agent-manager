package server

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

const snapshotExternalRootsPrefix = ".sam-snapshot-roots"

const (
	snapshotRootCodex    = "codex"
	snapshotRootClaude   = "claude"
	snapshotRootOpenCode = "opencode"
	// snapshotRootAttachments holds files attached to the chat. It is saved like optional HOME
	// files, not like harness state.
	snapshotRootAttachments = "attachments"
)

// snapshotExternalRootNames are the roots outside HOME a HOME archive may contain.
var snapshotExternalRootNames = []string{snapshotRootCodex, snapshotRootClaude, snapshotRootOpenCode, snapshotRootAttachments}

type snapshotArchiveRoot struct {
	logicalName string
	path        string
	// relocated lists, for HOME, the harness state folders inside it that are roots of their own.
	relocated []string
}

// snapshotRootsBesideHome returns the harness state roots that HOME's own harness paths do not
// cover, the attached files, and which of these roots lie inside HOME. A state folder moved to
// another place in HOME (for example CODEX_HOME=~/work/codex) is a root too: it keeps its
// credential exclusions and stays required.
func snapshotRootsBesideHome(home string, getenv func(string) string) (roots []snapshotArchiveRoot, relocated []string, err error) {
	candidates, err := externalSnapshotRootCandidates(home, getenv)
	if err != nil {
		return nil, nil, err
	}
	for _, candidate := range candidates {
		if candidate.path == "" {
			continue
		}
		if pathWithinRoot(home, candidate.path) {
			rel, err := filepath.Rel(home, candidate.path)
			if err != nil {
				return nil, nil, err
			}
			rel = filepath.ToSlash(rel)
			if rel == "." || snapshotPathHasPrefix(rel, snapshotHarnessPaths) {
				continue
			}
			relocated = append(relocated, rel)
		}
		roots = append(roots, candidate)
	}
	return append(roots, snapshotAttachmentsRoot(home)...), relocated, nil
}

func externalSnapshotRootCandidates(home string, getenv func(string) string) ([]snapshotArchiveRoot, error) {
	dataHome := strings.TrimSpace(getenv("XDG_DATA_HOME"))
	if dataHome == "" {
		dataHome = filepath.Join(home, ".local", "share")
	}
	candidates := []snapshotArchiveRoot{
		{logicalName: snapshotRootCodex, path: strings.TrimSpace(getenv("CODEX_HOME"))},
		{logicalName: snapshotRootClaude, path: strings.TrimSpace(getenv("CLAUDE_CONFIG_DIR"))},
		{logicalName: snapshotRootOpenCode, path: filepath.Join(dataHome, "opencode")},
	}
	for index := range candidates {
		candidate := &candidates[index]
		if candidate.path == "" {
			continue
		}
		candidate.path = filepath.Clean(candidate.path)
		if !filepath.IsAbs(candidate.path) || candidate.path == string(filepath.Separator) {
			return nil, fmt.Errorf("unsafe %s snapshot state root %q", candidate.logicalName, candidate.path)
		}
	}
	return candidates, nil
}

func pathWithinRoot(root, candidate string) bool {
	rel, err := filepath.Rel(filepath.Clean(root), filepath.Clean(candidate))
	return err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func snapshotArchiveName(logicalName, rel string) string {
	rel = filepath.ToSlash(filepath.Clean(rel))
	if logicalName == "" {
		return rel
	}
	return snapshotExternalRootsPrefix + "/" + logicalName + "/" + rel
}

func snapshotDisplayPath(logicalName, rel string) string {
	if logicalName == "" {
		return "~/" + filepath.ToSlash(rel)
	}
	if logicalName == snapshotRootAttachments {
		return snapshotAttachmentsDir + "/" + filepath.ToSlash(rel)
	}
	return "$" + strings.ToUpper(logicalName) + "_STATE/" + filepath.ToSlash(rel)
}

func shouldExcludeSnapshotRootPath(logicalName, rel string) bool {
	clean := filepath.ToSlash(filepath.Clean(rel))
	if logicalName == "" {
		return shouldExcludeHomePath(clean)
	}
	return snapshotPathHasPrefix(clean, snapshotRootExcludePrefixes[logicalName]) || snapshotRootExcludeFiles[logicalName][clean]
}

// shouldSkipSnapshotCapturePath reports whether a new snapshot leaves rel out:
// every restore-time exclusion plus the capture-only regenerable caches.
func shouldSkipSnapshotCapturePath(logicalName, rel string) bool {
	return shouldExcludeSnapshotRootPath(logicalName, rel) ||
		snapshotPathHasPrefix(filepath.ToSlash(filepath.Clean(rel)), snapshotCaptureExcludePrefixes(logicalName))
}

// snapshotCaptureExcludePrefixes returns the capture-only exclusions for HOME
// (logicalName "") or for an external harness root.
func snapshotCaptureExcludePrefixes(logicalName string) []string {
	if logicalName == "" {
		return homeCaptureExcludePrefixes
	}
	return snapshotRootCaptureExcludePrefixes[logicalName]
}

func snapshotPathHasPrefix(clean string, prefixes []string) bool {
	for _, prefix := range prefixes {
		if clean == prefix || strings.HasPrefix(clean, prefix+"/") {
			return true
		}
	}
	return false
}

var snapshotRootExcludePrefixes = map[string][]string{
	snapshotRootCodex:    {"tmp"},
	snapshotRootClaude:   {"debug"},
	snapshotRootOpenCode: {"cache"},
}

// snapshotRootCaptureExcludePrefixes is the capture-only counterpart of
// snapshotRootExcludePrefixes. See homeCaptureExcludePrefixes.
var snapshotRootCaptureExcludePrefixes = map[string][]string{
	snapshotRootCodex: {"cache"},
}

var snapshotRootExcludeFiles = map[string]map[string]bool{
	snapshotRootCodex: {
		"auth.json":   true,
		"config.toml": true,
	},
	snapshotRootClaude: {
		".credentials.json": true,
		"credentials.json":  true,
	},
	snapshotRootOpenCode: {
		"auth.json":        true,
		"credentials.json": true,
		"providers.json":   true,
	},
}

// homeExcludePrefixes are HOME-relative path prefixes whose entire subtree is
// excluded from the snapshot tar. Two kinds live here: bulky re-provisioned
// caches (safe to drop) and credential-bearing paths that MUST never reach R2
// (the HOME tar is uploaded to 7-day R2 storage). Restore re-provisions all
// credentials fresh from the control plane, so excluding them is lossless.
// Matched on whole path segments: ".ssh" excludes ".ssh" and ".ssh/id_ed25519"
// but not ".sshfoo" or ".config/gh-other".
var homeExcludePrefixes = []string{
	// Caches — bulky, re-fetchable.
	".cache", ".npm", ".cargo", ".rustup", ".local/bin", ".local/lib", "node_modules", ".docker",
	".codex/tmp", ".claude/debug", ".oh-my-zsh", ".vscode-server",
	"go/pkg", ".local/share/pnpm", ".nvm", ".bun/install/cache", ".gradle", ".m2",
	// Native Claude executables are reinstalled; resumable state lives in .claude.
	".local/share/claude/versions",
	// Credential-bearing paths — plaintext secrets must never be uploaded.
	".ssh", ".aws", ".netrc", ".npmrc", ".config/gh", ".kube", ".azure", ".config/gcloud",
	// Reserved snapshot namespace. HOME content must never be able to masquerade
	// as a control-plane-selected external harness root.
	snapshotExternalRootsPrefix,
}

// homeCaptureExcludePrefixes are regenerable HOME subtrees, and one credential
// file, that a new snapshot skips but restore still accepts:
//   - Codex's downloaded remote plugin catalog and tools cache (.codex/cache)
//   - globally installed npm packages, including the agent CLIs reinstalled at
//     session start (.npm-global)
//   - uv tool and Python installs (.local/share/uv)
//   - Antigravity's embedded helper binaries, unpacked on each launch
//     (.gemini/antigravity/bin). Conversations that LoadSession resumes live
//     in .gemini/antigravity-acp and are kept.
//
// Antigravity's plugin secret store (.config/antigravity) is never uploaded
// either. It is capture-only rather than a restore-rejecting credential path
// because a user could have run Antigravity in a workspace before SAM excluded
// it, and rejecting those snapshots would stop them from waking.
//
// They count against the snapshot budget for nothing. Their symlinks also used
// to mark otherwise complete snapshots "entries-skipped", which keeps a session
// awake now that sleep requires a complete snapshot.
//
// They are deliberately NOT in homeExcludePrefixes. Restore rejects an archive
// that contains an excluded path (validateSnapshotHomeTar and the standalone
// extractor), and snapshots captured before these prefixes were skipped
// legitimately contain them and must still wake.
var homeCaptureExcludePrefixes = []string{
	".codex/cache", ".npm-global", ".local/share/uv",
	".gemini/antigravity/bin", ".config/antigravity",
	// Where `git credential store` keeps plaintext tokens when it uses the XDG
	// path (~/.git-credentials is in homeExcludeFiles). Capture-only: sessions
	// asleep since before this line can hold the file and must still wake.
	".config/git/credentials",
}

// homeExcludeFiles are exact HOME-relative files excluded from the tar. Their
// parent directories (.claude, .codex) ALSO hold harness transcript/session
// state that LoadSession-resume depends on, so only the credential file itself
// is dropped — never the whole directory.
var homeExcludeFiles = map[string]bool{
	".claude/.credentials.json": true,
	".codex/auth.json":          true,
	// Generated runtime configuration can contain callback-token URLs (Codex)
	// or literal MCP bearer tokens and header values (Vibe). It is regenerated
	// from fresh control-plane credentials before the restored harness is loaded.
	".codex/config.toml": true,
	".vibe/config.toml":  true,
	".git-credentials":   true,
	".pypirc":            true,
}

func shouldExcludeHomePath(rel string) bool {
	clean := filepath.ToSlash(rel)
	return homeExcludeFiles[clean] || snapshotPathHasPrefix(clean, homeExcludePrefixes)
}

func rejectSymlinkPath(root, target string) error {
	rel, err := filepath.Rel(root, target)
	if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return fmt.Errorf("snapshot target is outside home")
	}
	current := root
	for _, part := range strings.Split(rel, string(filepath.Separator)) {
		current = filepath.Join(current, part)
		info, statErr := os.Lstat(current)
		if os.IsNotExist(statErr) {
			continue
		}
		if statErr != nil {
			return statErr
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("snapshot target traverses symlink: %s", rel)
		}
	}
	return nil
}
