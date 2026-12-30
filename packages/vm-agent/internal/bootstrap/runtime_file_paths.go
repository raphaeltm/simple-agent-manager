package bootstrap

import (
	"context"
	"fmt"
	"os/exec"
	"path/filepath"
	"strings"

	"github.com/workspace/vm-agent/internal/container"
)

// Resolve existing directory aliases before choosing a root writer. This uses
// POSIX shell directory traversal, including missing descendants, rather than
// requiring realpath or a language runtime in a repository's image. A leaf
// symlink needs different semantics and is refused for a potential root write.
const runtimeFilePhysicalPathsScript = `
[ ! -L "$1" ] || exit 76
directory() (
  pending=
  current=$1
  while [ ! -d "$current" ]; do
    [ ! -e "$current" ] && [ ! -L "$current" ] || exit 74
    pending="/${current##*/}$pending"
    current=${current%/*}
    [ -n "$current" ] || current=/
  done
  cd -P "$current" || exit 75
  printf '%s%s\000' "${PWD%/}" "$pending"
)
directory "${1%/*}" || exit $?
shift
directory "$1" || exit $?
shift
for path do
  if [ -n "$path" ]; then directory "$path" || printf '\000'; else printf '\000'; fi
done
`

func physicalRuntimeFileWriter(ctx context.Context, containerID string, locations runtimeFileLocations, target string) (string, bool, error) {
	names := []string{"CLAUDE_CONFIG_DIR", "CODEX_HOME", "XDG_DATA_HOME"}
	args := []string{"exec", "-u", "root", containerID, "sh", "-c", runtimeFilePhysicalPathsScript, "sam-runtime-path", target, locations.home}
	for _, name := range names {
		args = append(args, locations.state[name])
	}
	out, err := exec.CommandContext(ctx, container.DockerCLIPath(), args...).Output()
	if err != nil {
		return "", false, fmt.Errorf("runtime_file_write_failed: phase=runtime_files folder=runtime-file-parent category=%s", runtimeFileErrorCategory(err))
	}
	paths := strings.Split(string(out), "\x00")
	if len(paths) != len(names)+3 || paths[len(paths)-1] != "" {
		return "", false, fmt.Errorf("runtime_file_write_failed: phase=runtime_files folder=runtime-file-parent category=write_failed")
	}
	physical := runtimeFileLocations{home: paths[1], state: make(map[string]string, len(names))}
	for index, name := range names {
		physical.state[name] = paths[index+2]
	}
	_, folder, userOwned := physical.destination("", filepath.Join(paths[0], filepath.Base(target)))
	return folder, userOwned, nil
}
