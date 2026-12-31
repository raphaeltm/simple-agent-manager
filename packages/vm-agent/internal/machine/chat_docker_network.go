package machine

import (
	"context"
	"errors"
	"log/slog"
	"os"
	"path/filepath"
)

// Metadata services outside metadataNetwork: Alibaba Cloud and the older one of Oracle Cloud.
var otherMetadata = []string{"100.100.100.200", "192.0.0.192"}

// Azure's machine agent gets its settings here over HTTP. The name server at the same address uses UDP.
const azureWireServer = "168.63.129.16"

func ownNetwork(workspaceID string) string { return slotContainer(workspaceID) + "-own" }

func (spec launchSpec) network() string {
	if spec.FirstID != 0 {
		return ownNetwork(spec.WorkspaceID)
	}
	return slotContainer(spec.WorkspaceID)
}

// prepareNetwork creates the network that a chat's containers share. A release from before chats could
// have a Docker of their own knows nothing about it, and would start such a chat the other way, with the
// user id of all other chats. It would use a network with the usual name, so that one is made such that no
// container can join it: there the chat does not start until the machine has a newer release again.
func prepareNetwork(ctx context.Context, spec launchSpec) error {
	networks := [][]string{{slotContainer(spec.WorkspaceID)}}
	if spec.FirstID != 0 {
		// blockMetadata is about IPv4.
		networks = [][]string{{"--config-only", slotContainer(spec.WorkspaceID)}, {"--ipv6=false", spec.network()}}
	}
	for _, network := range networks {
		if command(ctx, "docker", "network", "inspect", network[len(network)-1]) == nil {
			continue
		}
		if err := command(ctx, "docker", append([]string{"network", "create", "--label", machineLabel}, network...)...); err != nil {
			return err
		}
	}
	return nil
}

// networkOf is where the network of a container is. This path is the container's own and is gone when
// the container is, so nothing that uses it later can end up in another network. A process number could.
func networkOf(ctx context.Context, container string) (string, error) {
	network, err := output(ctx, "docker", "inspect", "--type", "container", "--format", "{{.NetworkSettings.SandboxKey}}", container)
	if err == nil && !filepath.IsAbs(network) {
		err = errors.New("Docker did not say where the workspace's network is")
	}
	return network, err
}

// blockMetadata makes the clouds' metadata services unreachable in the network of a container. The
// chat's agent waits for metadataNetwork, so that one comes last.
func blockMetadata(ctx context.Context, spec launchSpec, container string) error {
	network, err := networkOf(ctx, container)
	if err != nil {
		return err
	}
	var rules [][]string
	if spec.FirstID != 0 {
		for _, address := range otherMetadata {
			rules = append(rules, []string{"route", "add", "unreachable", address})
		}
		rules = append(rules, []string{"rule", "add", "to", azureWireServer, "ipproto", "tcp", "unreachable"})
	}
	for _, rule := range append(rules, []string{"route", "add", "unreachable", metadataNetwork}) {
		if err := command(ctx, "nsenter", append([]string{"--net=" + network, "ip"}, rule...)...); err != nil {
			return err
		}
	}
	return nil
}

// removeLostChatDockers removes what is left of chats that a release deleted that knew nothing about it.
func (l Layout) removeLostChatDockers(ctx context.Context) error {
	numbering.Lock() // so that no chat begins or moves meanwhile
	defer numbering.Unlock()
	has, err := l.blocksOfChats()
	if err != nil {
		return err
	}
	kept, err := os.ReadDir(l.chatDockers())
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	for _, docker := range kept {
		if exists(l.SlotDir(docker.Name())) {
			continue
		}
		slog.Warn("machine: removing the Docker of a chat that is gone", "workspaceId", docker.Name())
		if err := errors.Join(stopChatDocker(ctx, docker.Name()), unlessMissing(command(ctx, "docker", "network", "rm", ownNetwork(docker.Name())))); err != nil {
			return err
		}
		if err := os.RemoveAll(l.ChatDocker(docker.Name())); err != nil {
			return err
		}
	}
	accounts, err := chatUsers()
	if err != nil {
		return err
	}
	for _, first := range accounts {
		if has[first] {
			continue
		}
		if err := errors.Join(noChatProcesses(ctx, first), deleteChatUser(ctx, first)); err != nil {
			return err
		}
	}
	return nil
}
