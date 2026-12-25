package machine

import (
	"context"
	"fmt"
	"os/exec"
	"strings"

	"github.com/workspace/vm-agent/internal/acp"
)

// launchSpec is one slot's agent process, in terms every system understands.
type launchSpec struct {
	WorkspaceID string
	Index       int
	Binary      string
	Args        []string
	EnvFile     string   // KEY=value lines, readable only by the supervisor
	Env         []string // the same values, for drivers that cannot read the file
	Dir         string   // the slot's own directory, the only one it may write
	MemoryMaxMB int
}

// launcher confines and runs a slot. A driver is everything that differs between systems; the
// rest of the package does not know which one is in use.
type launcher interface {
	// Prepare creates the slot's system user, if the driver uses one, and gives it Dir.
	Prepare(ctx context.Context, spec launchSpec) error
	// Start runs the agent so that it outlives the supervisor.
	Start(ctx context.Context, spec launchSpec) error
	// Stop ends every process of the slot. Stopping a slot that is not running succeeds.
	Stop(ctx context.Context, workspaceID string, index int) error
}

func newLauncher(layout Layout, options SlotOptions) (launcher, error) {
	switch options.Driver {
	case "native":
		return newNativeLauncher(layout), nil
	case "container":
		if _, err := exec.LookPath("docker"); err != nil {
			return nil, fmt.Errorf("the container driver needs Docker: %w", err)
		}
		return containerLauncher{layout: layout, image: options.Image}, nil
	default:
		return nil, fmt.Errorf("unknown slot driver %q", options.Driver)
	}
}

// maxSlotUsers bounds the search for slot users an uninstall has to delete.
const maxSlotUsers = 64

func slotUnit(workspaceID string) string { return "sam-ws-" + strings.ToLower(workspaceID) }

func command(ctx context.Context, name string, args ...string) error {
	out, err := exec.CommandContext(ctx, name, args...).CombinedOutput()
	if err != nil {
		return fmt.Errorf("%s: %w: %s", name, err, strings.TrimSpace(string(out)))
	}
	return nil
}

// containerLauncher runs a slot in a container. The agent, Node and the coding agents come from
// the machine, read-only, so any image with a shell and Git works and nothing is built.
type containerLauncher struct {
	layout Layout
	image  string
}

func (containerLauncher) Prepare(context.Context, launchSpec) error { return nil }

func (c containerLauncher) Start(ctx context.Context, spec launchSpec) error {
	_ = c.Stop(ctx, spec.WorkspaceID, spec.Index)
	args := []string{"run", "--detach", "--name", slotUnit(spec.WorkspaceID),
		"--restart", "unless-stopped", "--init",
		// The slot's agent listens on loopback only, and the supervisor is on the host's loopback.
		"--network", "host",
		"--env-file", spec.EnvFile, "--env", "IS_SANDBOX=1",
		"--volume", spec.Dir + ":" + spec.Dir,
		"--workdir", spec.Dir}
	for _, shared := range []string{spec.Binary, c.layout.Node(), c.layout.Agents(), acp.SharedCodexRuntimeRoot} {
		args = append(args, "--volume", shared+":"+shared+":ro")
	}
	if spec.MemoryMaxMB > 0 {
		args = append(args, "--memory", fmt.Sprintf("%dm", spec.MemoryMaxMB))
	}
	args = append(args, "--entrypoint", spec.Binary, c.image)
	return command(ctx, "docker", append(args, spec.Args...)...)
}

func (containerLauncher) Stop(ctx context.Context, workspaceID string, _ int) error {
	err := command(ctx, "docker", "rm", "--force", slotUnit(workspaceID))
	if err != nil && strings.Contains(err.Error(), "No such container") {
		return nil
	}
	return err
}
