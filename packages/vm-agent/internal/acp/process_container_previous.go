package acp

import (
	"context"
	"errors"
	"fmt"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

// containerPreviousAgentsScript lists every live process in the container and marks the ones a
// coding agent launch owns, whichever launch it was. It prints the containerSnapshotScript format
// and, like it, never lets environment contents leave the container. A finished process that was
// not reaped yet holds no files, so it is left out.
//
// The marker is matched as a whole NUL-separated entry, so the value of another variable cannot pose
// as it. A live process whose environment cannot be read could be an agent, so the list then stays
// incomplete: the caller may not start another agent. Reading another user's environment needs
// CAP_SYS_PTRACE, which root in an unprivileged container lacks; the script runs privileged for that.
const containerPreviousAgentsScript = `
name=$1
for path in /proc/[0-9]*; do
 IFS= read -r stat 2>/dev/null < "$path/stat" || continue
 rest=${stat##*) }
 set -- $rest
 [ "$#" -ge 20 ] && [ "$1" != Z ] || continue
 parent=$2
 session=$4
 shift 19
 if ! entries=$(tr '\0\n' '\n\001' 2>/dev/null < "$path/environ"); then
  [ -e "$path/stat" ] && exit 3
  continue
 fi
 owned=0
 case "
$entries" in *"
$name="*) owned=1 ;; esac
 printf '%s %s %s %s %s\n' "${path##*/}" "$parent" "$1" "$owned" "$session"
done
printf 'complete\n'
`

const previousAgentsPollInterval = 250 * time.Millisecond

// EndPreviousContainerAgents ends the coding agents that an earlier run of this VM agent left in a
// container, and returns how many processes that were. A docker exec outlives its client, so an agent
// goes on working when the VM agent is killed. Two agents must never work in the same files, so an
// error means the caller may not start another one yet.
//
// The caller must know that no agent of its own is running in the container.
func EndPreviousContainerAgents(ctx context.Context, dockerExecutable, containerID string, grace time.Duration) (int, error) {
	if dockerExecutable == "" {
		dockerExecutable = DefaultDockerExecutable
	}
	if !filepath.IsAbs(dockerExecutable) {
		return 0, errors.New("the Docker executable must be an absolute path")
	}
	if containerID == "" {
		return 0, errors.New("container is required")
	}
	if grace <= 0 {
		grace = DefaultStopGracePeriod
	}
	previous := &AgentProcess{containerID: containerID, dockerExecutable: dockerExecutable}
	left, err := previous.capturePreviousAgents(ctx)
	if err != nil || left == 0 {
		return 0, err
	}
	for _, signal := range []syscall.Signal{syscall.SIGTERM, syscall.SIGKILL} {
		if err := previous.signalContainerTargets(signal); err != nil {
			return 0, err
		}
		for deadline := time.Now().Add(grace); left > 0; {
			if left, err = previous.capturePreviousAgents(ctx); err != nil {
				return 0, err
			}
			if left == 0 || time.Now().After(deadline) {
				break
			}
			select {
			case <-ctx.Done():
				return 0, ctx.Err()
			case <-time.After(previousAgentsPollInterval):
			}
		}
		if left == 0 {
			return len(previous.containerTargets), nil
		}
	}
	return 0, fmt.Errorf("%d processes of the previous coding agent are still running", left)
}

// capturePreviousAgents adds what it finds to the targets and returns how many targets still run.
// Targets stay known after their parent ended, when nothing else ties them to an agent any more.
func (p *AgentProcess) capturePreviousAgents(ctx context.Context) (int, error) {
	ctx, cancel := context.WithTimeout(ctx, p.containerCommandTimeout()+DefaultStopGracePeriod)
	defer cancel()
	out, err := exec.CommandContext(ctx, p.dockerCommandPath(), "exec", "--privileged", "-u", "0", p.containerID,
		"sh", "-c", containerPreviousAgentsScript, "sam-previous-agents", containerOwnerEnv).Output()
	if err != nil {
		return 0, fmt.Errorf("look for a previous coding agent: %w", err)
	}
	if !strings.HasSuffix(string(out), "complete\n") {
		return 0, errors.New("look for a previous coding agent: the process list is incomplete")
	}
	processes := parseContainerProcessSnapshot(string(out))
	p.retainOwnedContainerProcesses(processes)
	running := 0
	for pid, start := range p.containerTargets {
		if process, ok := processes[pid]; ok && process.start == start {
			running++
		}
	}
	return running, nil
}
