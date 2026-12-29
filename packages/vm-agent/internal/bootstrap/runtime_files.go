package bootstrap

import (
	"context"
	"fmt"
	"os/exec"
	"path/filepath"
	"strings"

	"github.com/workspace/vm-agent/internal/config"
)

// Home files must be created by the same user as the agent. A root mkdir for
// /home/node/.claude/settings.json leaves .claude at 0755, and Claude cannot
// create projects later during compaction. System destinations still need root.
// Existing ownership and modes are deliberately not repaired here.
func writeProjectRuntimeFile(ctx context.Context, cfg *config.Config, containerID, workDir, path, content string) error {
	args := []string{"exec"}
	if cfg.ContainerUser != "" {
		args = append(args, "-u", cfg.ContainerUser)
	}
	args = append(args, containerID, "sh", "-c", `printf '%s' "$HOME"`)
	output, err := exec.CommandContext(ctx, "docker", args...).Output()
	if err != nil {
		return fmt.Errorf("resolve runtime file home: %w", err)
	}
	home := filepath.Clean(string(output))
	if !filepath.IsAbs(home) || home == "/" {
		return fmt.Errorf("resolve runtime file home: invalid home directory")
	}
	target := path
	if strings.HasPrefix(path, "~/") {
		target = filepath.Join(home, strings.TrimPrefix(path, "~/"))
	} else if !filepath.IsAbs(path) {
		target = filepath.Join(workDir, path)
	}
	user := "root"
	script := `mkdir -p "$1" && cat > "$2"`
	if strings.HasPrefix(target, home+"/") {
		user = cfg.ContainerUser
		// Only new files/directories are restricted. Never loosen a saved mode or
		// recursively change HOME; old unwriteable state is diagnosed at startup.
		script = "umask 077; " + script
	}
	args = []string{"exec", "-i"}
	if user != "" {
		args = append(args, "-u", user)
	}
	args = append(args, containerID, "sh", "-c", script, "sam-runtime-file", filepath.Dir(target), target)
	cmd := exec.CommandContext(ctx, "docker", args...)
	cmd.Stdin = strings.NewReader(content)
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("write project runtime file: %w", err)
	}
	return nil
}
