package machine

import (
	"context"
	"strconv"

	"github.com/workspace/vm-agent/internal/samtools"
)

// Namespace: a slot container has a Docker network of its own, so its namespace is the slot's alone.
func (containerLauncher) Namespace(ctx context.Context, workspaceID string) (samtools.ContainerNamespace, error) {
	ctx, cancel := context.WithTimeout(ctx, containerQueryTimeout)
	defer cancel()
	return samtools.ResolveContainerNamespace(ctx, samtools.DockerInspector("docker"), slotContainer(workspaceID))
}

// SamToolsPorts: any free port of the container's own network is the slot's alone.
func (containerLauncher) SamToolsPorts(string) ([]int, error) { return nil, nil }

// SamToolsNeedsStandIn: the container's namespace decides who reaches its listeners.
func (containerLauncher) SamToolsNeedsStandIn() bool { return false }

// CarriesAIRoute: the machine service keeps the workspace credential outside the container and
// carries the chat's AI calls on the listener in the container's namespace.
func (containerLauncher) CarriesAIRoute() bool { return true }

// SamToolsProbes: nothing to test where a namespace keeps listeners to their slot.
func (containerLauncher) SamToolsProbes() []int { return nil }

// GuardSamTools: the container's namespace keeps its listeners to it.
func (containerLauncher) GuardSamTools(context.Context, int) error { return nil }

// startedNamespace is the namespace of a slot container that Start has just run, as process pid.
func startedNamespace(ctx context.Context, name, pid string) (samtools.ContainerNamespace, error) {
	n, err := strconv.Atoi(pid)
	if err != nil {
		return samtools.ContainerNamespace{}, err
	}
	return samtools.ResolveContainerNamespace(ctx, func(context.Context, string) (int, error) { return n, nil }, name)
}

// slotNetwork opens the slot's SAM tools listeners in the network of a container just started,
// before the slot's agent can run anything there (it waits for the metadata route that comes next).
func (m *slotManager) slotNetwork(workspaceID string) func(samtools.ContainerNamespace) func() {
	return func(ns samtools.ContainerNamespace) func() {
		if slot := m.get(workspaceID); slot != nil {
			m.openSamTools(workspaceID, ns, activeSamTools(slot.SamTools))
		}
		return func() { m.closeSamTools(workspaceID) }
	}
}
