package bootstrap

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/workspace/vm-agent/internal/config"
)

// defaultDevcontainerConfigPathFor is where one workspace's generated default
// devcontainer.json is written.
//
// The file carries workspace-specific values (the workspace volume in
// workspaceMount, workspaceFolder, and the git credential helper bind mount), and
// `devcontainer up --override-config` reads it after the write. Setups on one node
// run concurrently: lightweight setups skip the build slot
// (server.provisionBuildsDevcontainer), and recovery, restore and boot never took
// it. A single node-wide path would let one setup start with another workspace's
// volume and credential helper, so the configured path is suffixed with the
// workspace ID. One workspace provisions at a time under its lifecycle lock, so a
// per-workspace path has a single writer. A config without a workspace ID (the
// legacy single boot workspace) keeps the configured path.
func defaultDevcontainerConfigPathFor(cfg *config.Config) string {
	return defaultDevcontainerConfigPath(cfg.DefaultDevcontainerConfigPath, cfg.WorkspaceID)
}

func defaultDevcontainerConfigPath(configuredPath, workspaceID string) string {
	configPath := configuredPath
	if configPath == "" {
		configPath = config.DefaultDevcontainerConfigPath
	}
	// The same sanitizer the credential helper path uses, so an identifier can
	// never add a path separator or a parent reference.
	id := sanitizeWorkspaceID(workspaceID)
	if id == "" {
		return configPath
	}
	ext := filepath.Ext(configPath)
	return strings.TrimSuffix(configPath, ext) + "-" + id + ext
}

// RemoveDefaultDevcontainerConfigFromHost deletes one workspace's generated
// default devcontainer.json during workspace deletion. It never touches the
// shared configured path: a workspace ID that sanitizes to nothing removes
// nothing. A missing file is not an error.
func RemoveDefaultDevcontainerConfigFromHost(configuredPath, workspaceID string) error {
	if sanitizeWorkspaceID(workspaceID) == "" {
		return nil
	}
	path := defaultDevcontainerConfigPath(configuredPath, workspaceID)
	if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
		return fmt.Errorf("failed to remove workspace default devcontainer config: %w", err)
	}
	return nil
}

// ClonedRepositoryHasNoDevcontainerConfig reports whether workspaceDir already
// holds a cloned repository (a .git entry) with no devcontainer config. For such
// a workspace with no named config, PrepareWorkspace keeps the clone
// (ensureRepositoryReady skips it when .git exists) and starts the ready-made
// default image without a build, exactly as for a lightweight setup. Before the
// first clone it returns false: whether the repository has a config is not known
// yet, so a create still counts as a possible build.
func ClonedRepositoryHasNoDevcontainerConfig(workspaceDir string) bool {
	if strings.TrimSpace(workspaceDir) == "" {
		return false
	}
	if _, err := os.Stat(filepath.Join(workspaceDir, ".git")); err != nil {
		return false
	}
	return !hasDevcontainerConfig(workspaceDir)
}
