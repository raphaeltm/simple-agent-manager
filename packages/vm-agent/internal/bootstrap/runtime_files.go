package bootstrap

import (
	"context"
	"errors"
	"fmt"
	"os/exec"
	"path/filepath"
	"strings"

	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/container"
)

// Home files must be created by the same user as the agent. A root mkdir for
// /home/node/.claude/settings.json leaves .claude at 0755, and Claude cannot
// create projects later during compaction. System destinations still need root.
// Existing ownership and modes are deliberately not repaired here.
type runtimeFileLocations struct {
	home  string
	state map[string]string // fixed environment name -> effective absolute path
}

func resolveRuntimeFileLocations(ctx context.Context, cfg *config.Config, containerID string, envVars []ProjectRuntimeEnvVar) (runtimeFileLocations, error) {
	// This is the same non-secret overlay ACP applies at launch, not merely the
	// image environment. Resolve once per batch, never per file. These are the
	// supported state-root overrides also enumerated by snapshot restore.
	args := []string{"exec"}
	if cfg.ContainerUser != "" {
		args = append(args, "-u", cfg.ContainerUser)
	}
	args = append(args, containerID, "sh", "-c", `printf '%s\000%s\000%s\000%s' "$HOME" "$CLAUDE_CONFIG_DIR" "$CODEX_HOME" "$XDG_DATA_HOME"`)
	output, err := exec.CommandContext(ctx, container.DockerCLIPath(), args...).Output()
	if err != nil {
		return runtimeFileLocations{}, fmt.Errorf("resolve runtime file locations: %w", err)
	}
	values := strings.Split(string(output), "\x00")
	names := []string{"HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "XDG_DATA_HOME"}
	if len(values) != len(names) {
		return runtimeFileLocations{}, fmt.Errorf("resolve runtime file locations: invalid response")
	}
	locations := make(map[string]string, len(names))
	for index, key := range names {
		locations[key] = values[index]
	}
	for _, env := range envVars {
		key := strings.TrimSpace(env.Key)
		if _, relevant := locations[key]; relevant {
			if env.IsSecret {
				return runtimeFileLocations{}, fmt.Errorf("resolve runtime file locations: protected state path is unsupported")
			}
			locations[key] = env.Value
		}
	}
	home, err := validateRuntimeFileHome(locations["HOME"])
	if err != nil {
		return runtimeFileLocations{}, err
	}
	delete(locations, "HOME")
	for key, value := range locations {
		if value == "" {
			delete(locations, key)
			continue
		}
		if !filepath.IsAbs(value) || filepath.Clean(value) == "/" {
			return runtimeFileLocations{}, fmt.Errorf("resolve runtime file locations: invalid state directory")
		}
		locations[key] = filepath.Clean(value)
	}
	return runtimeFileLocations{home: home, state: locations}, nil
}

func validateRuntimeFileHome(value string) (string, error) {
	home := filepath.Clean(value)
	if !filepath.IsAbs(home) || home == "/" {
		return "", fmt.Errorf("resolve runtime file home: invalid home directory")
	}
	return home, nil
}

// Exit codes are a private protocol of this script, not parsed stderr. Parent
// checks run as the selected writer, including when an older image has already
// left a root-owned state folder. Never repair its mode or ownership.
const runtimeFileWriteScript = `parent=$1
while [ ! -e "$parent" ]; do parent=$(dirname "$parent"); done
[ -d "$parent" ] || exit 74
[ -x "$parent" ] || exit 73
if [ -e "$2" ]; then
  [ -w "$2" ] || exit 73
else
  [ -w "$parent" ] || exit 73
fi
mkdir -p "$1" || exit 75
cat > "$2" || exit 75
`

func writeProjectRuntimeFile(ctx context.Context, cfg *config.Config, containerID, workDir string, locations runtimeFileLocations, path, content string) error {
	target, folder, userOwned := locations.destination(workDir, path)
	if !userOwned {
		var err error
		folder, userOwned, err = physicalRuntimeFileWriter(ctx, containerID, locations, target)
		if err != nil {
			return err
		}
	}
	user := "root"
	script := runtimeFileWriteScript
	if userOwned {
		user = cfg.ContainerUser
		// Only new entries are restricted. Never loosen a saved mode or
		// recursively change HOME; old unwriteable state is diagnosed early.
		script = "umask 077; " + script
	}
	args := []string{"exec", "-i"}
	if user != "" {
		args = append(args, "-u", user)
	}
	args = append(args, containerID, "sh", "-c", script, "sam-runtime-file", filepath.Dir(target), target)
	cmd := exec.CommandContext(ctx, container.DockerCLIPath(), args...)
	cmd.Stdin = strings.NewReader(content)
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("runtime_file_write_failed: phase=runtime_files folder=%s category=%s", folder, runtimeFileErrorCategory(err))
	}
	return nil
}

func (locations runtimeFileLocations) destination(workDir, path string) (target, folder string, userOwned bool) {
	home := locations.home
	target = path
	if strings.HasPrefix(path, "~/") {
		target = filepath.Join(home, strings.TrimPrefix(path, "~/"))
	} else if !filepath.IsAbs(path) {
		target = filepath.Join(workDir, path)
	}
	folder = "runtime-file-parent"
	inHome := strings.HasPrefix(target, home+"/")
	for _, name := range []string{"CLAUDE_CONFIG_DIR", "CODEX_HOME", "XDG_DATA_HOME"} {
		if root := locations.state[name]; root != "" && strings.HasPrefix(target, root+"/") {
			folder = name
			break
		}
	}
	if inHome || folder != "runtime-file-parent" {
		userOwned = true
		if inHome {
			folder = "HOME/runtime-file-parent"
		}
		rel := strings.TrimPrefix(target, home+"/")
		for _, root := range []string{".claude", ".codex", ".gemini", ".vibe", ".config/opencode", ".local/share/opencode", ".local/share/amp"} {
			if strings.HasPrefix(rel, root+"/") {
				folder = "HOME/" + root
				break
			}
		}
	}
	return
}

func runtimeFileErrorCategory(err error) string {
	var exit *exec.ExitError
	if errors.As(err, &exit) {
		switch exit.ExitCode() {
		case 73:
			return "permission_denied"
		case 74:
			return "not_directory"
		case 76:
			return "unsupported_symlink"
		}
	}
	return "write_failed"
}
