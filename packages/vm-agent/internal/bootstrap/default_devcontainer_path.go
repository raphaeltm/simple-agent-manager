package bootstrap

import (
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
	configPath := cfg.DefaultDevcontainerConfigPath
	if configPath == "" {
		configPath = config.DefaultDevcontainerConfigPath
	}
	id := sanitizeConfigPathComponent(cfg.WorkspaceID)
	if id == "" {
		return configPath
	}
	ext := filepath.Ext(configPath)
	return strings.TrimSuffix(configPath, ext) + "-" + id + ext
}

// sanitizeConfigPathComponent keeps only characters that are safe in a file name,
// so an identifier can never add a path separator or a parent reference.
func sanitizeConfigPathComponent(value string) string {
	var b strings.Builder
	for _, r := range strings.TrimSpace(value) {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9', r == '-', r == '_':
			b.WriteRune(r)
		}
	}
	return b.String()
}
