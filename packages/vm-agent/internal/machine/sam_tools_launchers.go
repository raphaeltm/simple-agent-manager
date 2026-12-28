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

// Namespace: a slot on a Mac is a user account on the machine's own network.
func (accountLauncher) Namespace(context.Context, string) (samtools.ContainerNamespace, error) {
	return samtools.ContainerNamespace{}, errNoSlotNetwork
}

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
