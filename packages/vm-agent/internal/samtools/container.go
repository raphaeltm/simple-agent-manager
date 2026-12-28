package samtools

import (
	"context"
	"fmt"
	"os/exec"
	"strconv"
	"strings"
)

// ContainerInspector returns the host PID of a running container's first process, or 0 when the
// container is not running. The default asks the Docker CLI.
type ContainerInspector func(ctx context.Context, containerID string) (int, error)

// DockerInspector returns a ContainerInspector that runs `docker inspect` with the given CLI.
func DockerInspector(dockerExecutable string) ContainerInspector {
	return func(ctx context.Context, containerID string) (int, error) {
		out, err := exec.CommandContext(ctx, dockerExecutable, "inspect", "--format", "{{.State.Pid}}", containerID).Output()
		if err != nil {
			return 0, fmt.Errorf("inspect container: %w", err)
		}
		pid, err := strconv.Atoi(strings.TrimSpace(string(out)))
		if err != nil {
			return 0, fmt.Errorf("inspect container: unexpected PID %q", strings.TrimSpace(string(out)))
		}
		return pid, nil
	}
}

// ContainerNamespace is a running container's network namespace.
type ContainerNamespace struct {
	Path string // /proc/<pid>/ns/net
	ID   string // device:inode, see NamespaceID
	pid  int
}

// ResolveContainerNamespace finds the network namespace of a running container.
func ResolveContainerNamespace(ctx context.Context, inspect ContainerInspector, containerID string) (ContainerNamespace, error) {
	pid, err := inspect(ctx, containerID)
	if err != nil {
		return ContainerNamespace{}, err
	}
	if pid <= 0 {
		return ContainerNamespace{}, fmt.Errorf("container is not running")
	}
	path := "/proc/" + strconv.Itoa(pid) + "/ns/net"
	id, err := NamespaceID(path)
	if err != nil {
		return ContainerNamespace{}, fmt.Errorf("read container network namespace: %w", err)
	}
	return ContainerNamespace{Path: path, ID: id, pid: pid}, nil
}

// Confirm checks, after a listener was opened at ns.Path, that the container still runs as the
// same process with the same namespace. A container that ended in between could have had its PID
// reused by another process, and the listener would then sit in that process's namespace.
func (ns ContainerNamespace) Confirm(ctx context.Context, inspect ContainerInspector, containerID string) error {
	again, err := ResolveContainerNamespace(ctx, inspect, containerID)
	if err != nil {
		return err
	}
	if again.pid != ns.pid || again.ID != ns.ID {
		return fmt.Errorf("container changed while its SAM tools listener was opened")
	}
	return nil
}
