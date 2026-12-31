package machine

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/opencontainers/selinux/go-selinux"
	"golang.org/x/sys/unix"

	"github.com/workspace/vm-agent/internal/chatengine"
	"github.com/workspace/vm-agent/internal/resourcehistory"
)

// The Docker of a chat with user ids of its own (chat_docker.go) is one service of systemd. It exists
// only while it runs: nothing is written to where services are defined. Its programs come from the
// image that the helper container uses too, so nothing is installed on the machine, and it sees that
// image's files, the chat's and its own, but none of the machine's.
//
// It shares the network of the container with the chat's agent, so both reach the same ports. It is
// not a container of the owner's Docker because those have no user ids of their own, and it does not run
// in the agent's container because it needs what that is denied.

const (
	chatUnitPrefix  = "sam-chat-"
	chatEngineName  = "sam-chat-engine"
	systemdSlice    = "/sys/fs/cgroup/system.slice"
	chatStopTimeout = 20 * time.Second
	// The clouds' metadata services under IPv6. The usual one is metadataNetwork.
	metadataIPv6 = "fd00:ec2::254 fd20:ce::254"
	// Entering a container's type is only allowed from this one, and only to files of this label.
	chatStarterLabel = "container_runtime_exec_t"
	chatFilesLabel   = "container_ro_file_t"
	// The chat's Docker sets up users and mounts of its own, which SELinux offers no narrower type for
	// without a change to the whole machine. What holds it are its user ids and what it sees.
	chatEngineContext = "system_u:system_r:spc_t:s0"
)

func chatUnit(workspaceID string) string {
	return chatUnitPrefix + strings.ToLower(workspaceID) + ".service"
}

// ChatEngine has the programs of the chats' Docker, in a directory for each version (see Docker). It is
// closed to this machine's users: some of these programs may do more than whoever starts them.
func (l Layout) ChatEngine() string {
	return filepath.Join(l.Root, "chat-engine", filepath.Base(l.Docker()))
}

// ChatDocker has what one chat's Docker keeps: images, containers and volumes.
func (l Layout) ChatDocker(workspaceID string) string {
	return filepath.Join(l.State(), "chat-docker", workspaceID)
}

// prepareChatEngine takes the programs out of the image. It is quick when they are there.
func (l Layout) prepareChatEngine(ctx context.Context, labels bool) error {
	to := l.ChatEngine()
	if exists(to) {
		return nil
	}
	fresh := to + ".new"
	if err := errors.Join(os.RemoveAll(fresh), os.MkdirAll(filepath.Dir(to), 0o700), os.Mkdir(fresh, 0o755)); err != nil {
		return err
	}
	defer os.RemoveAll(fresh)
	archive := fresh + ".tar"
	defer os.Remove(archive)
	if err := unlessMissing(command(ctx, "docker", "rm", "--force", chatEngineName)); err != nil {
		return err
	}
	if err := errors.Join(
		command(ctx, "docker", "create", "--name", chatEngineName, "--label", machineLabel, innerDockerImage),
		command(ctx, "docker", "export", "--output", archive, chatEngineName),
		command(ctx, "docker", "rm", "--force", "--volumes", chatEngineName)); err != nil {
		return err
	}
	// newuidmap has its right from an extended attribute, which tar otherwise leaves out.
	if err := command(ctx, "tar", "--extract", "--file", archive, "--directory", fresh, "--xattrs", "--xattrs-include=security.capability"); err != nil {
		return err
	}
	for _, name := range []string{"newuidmap", "newgidmap"} {
		if size, err := unix.Getxattr(filepath.Join(fresh, "usr/bin", name), "security.capability", nil); err != nil || size == 0 {
			return fmt.Errorf("this machine cannot keep the rights of %s, which a chat's own Docker needs: %w", name, err)
		}
	}
	sam := filepath.Join(fresh, filepath.Dir(chatengine.Inside))
	if err := errors.Join(os.MkdirAll(sam, 0o755), os.MkdirAll(filepath.Join(fresh, "engine"), 0o755), os.MkdirAll(filepath.Join(fresh, slotInside), 0o755),
		os.WriteFile(filepath.Join(fresh, chatengine.Inside), nil, 0o755), // something to mount SAM's program on
		os.Symlink(filepath.Base(chatengine.Inside), filepath.Join(sam, chatengine.PortProxy))); err != nil {
		return err
	}
	if labels {
		if err := selinux.Chcon(fresh, "system_u:object_r:"+chatFilesLabel+":s0", true); err != nil {
			return fmt.Errorf("SELinux refused a label that a chat's own Docker needs: %w", err)
		}
	}
	return os.Rename(fresh, to)
}

// writeChatAccounts writes what programs look users up in: for the chat's Docker, whose own user is the
// first of the block, and for the container of the chat's agent.
func (l Layout) writeChatAccounts(workspaceID string, first int) error {
	dir := l.ChatDocker(workspaceID)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	agent := first + slotUserID
	for name, content := range map[string]string{
		"passwd": fmt.Sprintf("root:x:0:0:root:/root:/bin/sh\nchat:x:%d:%d::/engine:/bin/sh\n", first, first),
		"group":  fmt.Sprintf("root:x:0:\nchat:x:%d:\n", first),
		// The user itself is id 0 in the containers, the rest of the block follows.
		"subids": fmt.Sprintf("chat:%d:%d\n", first+1, chatIDCount-1),
		// The name server of the network that the agent's container has.
		"resolv.conf": "nameserver 127.0.0.11\n",
		"agent-passwd": fmt.Sprintf("root:x:0:0:root:/root:/bin/bash\n%s:x:%d:%d::%s:/bin/bash\nnobody:x:65534:65534::/nonexistent:/usr/sbin/nologin\n",
			slotUserName, agent, agent, filepath.Join(slotInside, "home")),
		"agent-group": fmt.Sprintf("root:x:0:\n%s:x:%d:\nnogroup:x:65534:\n", slotUserName, agent),
	} {
		if err := replaceFile(filepath.Join(dir, name), []byte(content), 0o644); err != nil {
			return err
		}
	}
	return nil
}

// startChatDocker starts the chat's Docker in the network of the container with that name.
func (c containerLauncher) startChatDocker(ctx context.Context, spec launchSpec, container string) error {
	if err := errors.Join(c.layout.prepareChatEngine(ctx, c.selinux), addChatUser(ctx, spec.FirstID)); err != nil {
		return err
	}
	dir := c.layout.ChatDocker(spec.WorkspaceID)
	engine := filepath.Join(dir, "engine")
	// Images stay, as they do in the helper container. What was running does not.
	if err := os.RemoveAll(filepath.Join(engine, "run")); err != nil {
		return err
	}
	for _, folder := range []string{engine, filepath.Join(engine, "run")} {
		if err := errors.Join(os.MkdirAll(folder, 0o700), os.Lchown(folder, spec.FirstID, spec.FirstID)); err != nil {
			return err
		}
	}
	if c.selinux { // which needs another label on this one than on the machine's own
		if err := copyExecutable(spec.Binary, c.chatProgram(spec), func(copied string) error {
			return selinux.Chcon(copied, "system_u:object_r:"+chatStarterLabel+":s0", false)
		}); err != nil {
			return err
		}
	}
	// This path is the container's own and is gone when the container is, so a restart of the service
	// can never end up in another network. A process number could.
	network, err := output(ctx, "docker", "inspect", "--type", "container", "--format", "{{.NetworkSettings.SandboxKey}}", container)
	if err != nil {
		return err
	}
	if !filepath.IsAbs(network) {
		return errors.New("Docker did not say where the workspace's network is")
	}
	if err := command(ctx, "systemd-run", c.chatEngineArgs(spec, network)...); err != nil {
		why, _ := output(ctx, "journalctl", "--unit", chatUnit(spec.WorkspaceID), "--lines", "15", "--output", "cat", "--no-pager")
		return fmt.Errorf("the chat's own Docker did not start: %w: %s", err, why)
	}
	return nil
}

func (c containerLauncher) chatProgram(spec launchSpec) string {
	if c.selinux {
		return filepath.Join(c.layout.ChatDocker(spec.WorkspaceID), "vm-agent")
	}
	return spec.Binary
}

func (c containerLauncher) chatEngineArgs(spec launchSpec, network string) []string {
	dir := c.layout.ChatDocker(spec.WorkspaceID)
	args := []string{"--quiet", "--collect", "--unit=" + chatUnit(spec.WorkspaceID), "--service-type=notify"}
	for _, property := range []string{
		"Description=Docker of a SAM chat",
		"NotifyAccess=all",
		"User=" + chatUser(spec.FirstID), "Group=" + chatUser(spec.FirstID),
		"NetworkNamespacePath=" + network,
		"RootDirectory=" + c.layout.ChatEngine(),
		"MountAPIVFS=yes", "ProtectProc=invisible", "PrivateIPC=yes",
		"BindPaths=" + spec.Dir + ":" + slotInside + " " + filepath.Join(dir, "engine") + ":/engine" +
			// systemd shows /sys read-only to a service in another network. Containers could then not mount
			// theirs. Only root of the machine can change anything in it.
			" /sys:/sys",
		"BindReadOnlyPaths=" + strings.Join([]string{
			filepath.Join(dir, "passwd") + ":/etc/passwd", filepath.Join(dir, "group") + ":/etc/group",
			filepath.Join(dir, "subids") + ":/etc/subuid", filepath.Join(dir, "subids") + ":/etc/subgid",
			filepath.Join(dir, "resolv.conf") + ":/etc/resolv.conf", c.chatProgram(spec) + ":" + chatengine.Inside,
		}, " "),
		// Nothing the chat writes may stay on the machine outside its folders.
		"TemporaryFileSystem=/tmp:mode=1777 /var/tmp:mode=1777 /home:mode=0755 /dev/shm:mode=1777",
		"InaccessiblePaths=-/dev/mqueue",
		"DevicePolicy=closed", "DeviceAllow=/dev/net/tun rw", "DeviceAllow=/dev/fuse rw",
		"IPAddressDeny=" + metadataNetwork + " " + metadataIPv6,
		// Docker accounts for its containers below its own group, and all of it ends with the service.
		"Delegate=yes", "KillMode=control-group", "TimeoutStopSec=" + strconv.Itoa(int(chatStopTimeout.Seconds())),
		"TimeoutStartSec=" + strconv.Itoa(int(containerStartTimeout.Seconds())),
		"TasksMax=" + slotProcessLimit, "LimitNOFILE=1048576", "OOMScoreAdjust=500",
		// A container that runs out of its own memory must not end the whole Docker.
		"OOMPolicy=continue",
		"Restart=on-failure", "RestartSec=5", "StartLimitIntervalSec=0",
	} {
		args = append(args, "--property="+property)
	}
	if c.innerProfile != "" && c.innerProfile != "unconfined" {
		args = append(args, "--property=AppArmorProfile="+c.innerProfile)
	}
	args = append(args, "--setenv=HOME=/engine", "--setenv=XDG_RUNTIME_DIR=/engine/run",
		"--setenv=PATH=/usr/local/bin:/usr/bin:/usr/sbin:/bin:/sbin", "--")
	if c.selinux {
		args = append(args, chatengine.Inside, chatengine.EnterCommand, chatEngineContext)
	}
	return slices.Concat(args, []string{"/usr/local/bin/rootlesskit", "--state-dir=" + chatengine.StateDir,
		// The machine's Docker does the same for the containers of the helper container.
		"--net=slirp4netns", "--mtu=65520", "--slirp4netns-sandbox=auto", "--slirp4netns-seccomp=auto",
		// The agent's own ports are for the agent.
		"--disable-host-loopback",
		"--port-driver=builtin", "--copy-up=/etc", "--copy-up=/run", "--propagation=rslave",
		"--pidns", "--cgroupns", "--ipcns", "--utsns", "--evacuate-cgroup2=daemon",
		chatengine.Inside, chatengine.DaemonCommand, filepath.Join(slotInside, "run", "docker.sock"),
		"dockerd", "--host=" + innerDockerHost(slotInside), "--data-root=/engine/data", "--exec-root=/run/docker",
		"--pidfile=/run/docker.pid", "--exec-opt=native.cgroupdriver=cgroupfs", "--log-level=warn",
		"--group=" + strconv.Itoa(slotUserID),
		"--userland-proxy-path=" + filepath.Join(filepath.Dir(chatengine.Inside), chatengine.PortProxy)})
}

// stopChatDocker ends the chat's Docker with everything it started. It is safe to repeat.
func stopChatDocker(ctx context.Context, workspaceID string) error {
	return unlessNotLoaded(command(ctx, "systemctl", "stop", chatUnit(workspaceID)))
}

func unlessNotLoaded(err error) error {
	if err != nil && strings.Contains(err.Error(), "not loaded") {
		return nil
	}
	return err
}

// removeChatDocker also deletes what it kept, and proves that nothing of the chat runs any more. The
// chat's block is free once its folder is gone, which is what the caller deletes next.
func (l Layout) removeChatDocker(ctx context.Context, workspaceID string) error {
	first, err := l.slotChatIDs(workspaceID)
	if err != nil {
		return err
	}
	if first == 0 && !exists(l.ChatDocker(workspaceID)) {
		return nil
	}
	if err := stopChatDocker(ctx, workspaceID); err != nil {
		return err
	}
	if first != 0 {
		if err := errors.Join(noChatProcesses(ctx, first), deleteChatUser(ctx, first)); err != nil {
			return err
		}
	}
	return os.RemoveAll(l.ChatDocker(workspaceID))
}

// noChatProcesses waits a moment for the last ones to end.
func noChatProcesses(ctx context.Context, first int) error {
	ctx, cancel := context.WithTimeout(ctx, chatStopTimeout)
	defer cancel()
	for {
		left, err := chatProcesses(first)
		if err != nil || len(left) == 0 {
			return err
		}
		select {
		case <-ctx.Done():
			return fmt.Errorf("%d processes of the chat still run", len(left))
		case <-time.After(slotPollInterval):
		}
	}
}

// removeChatDockers does that for every chat, when SAM leaves the machine. The caller deletes the files.
func removeChatDockers(ctx context.Context) error {
	reserved, err := reservedChatIDs()
	if err != nil || reserved == 0 {
		return errors.Join(err, releaseChatIDs(ctx))
	}
	if err := unlessNotLoaded(command(ctx, "systemctl", "stop", chatUnitPrefix+"*.service")); err != nil {
		return err
	}
	accounts, err := accountRanges(accountIDs[0])
	if err != nil {
		return err
	}
	for _, account := range accounts {
		if account.first < reserved || account.first >= reserved+chatBlocks*chatIDCount {
			continue
		}
		if err := errors.Join(noChatProcesses(ctx, account.first), deleteChatUser(ctx, account.first)); err != nil {
			return err
		}
	}
	return releaseChatIDs(ctx)
}

func chatDockerUsage(workspaceID string) (usedPart, error) {
	path := filepath.Join(systemdSlice, chatUnit(workspaceID))
	if !exists(path) {
		return usedPart{}, errNotRunning
	}
	used, err := resourcehistory.ReadCgroupCounters(path)
	return usedPart{path, used}, err
}
