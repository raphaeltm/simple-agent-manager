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
	"syscall"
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
// not a container of the owner's Docker, although one can have another user: without --privileged it gets
// no control group to divide, so that memory limits in it silently do nothing, and --privileged
// containers in it fail. It does not run in the agent's container because it needs what that is denied.

const (
	chatUnitPrefix = "sam-chat-"
	chatEngineName = "sam-chat-engine"
	// chatRootlessKit is a path that no other program of the machine has: AppArmor knows it by that (loadInnerProfile).
	chatRootlessKit = "/sam/rootlesskit"
	// Another one for every change to what prepareChatEngine makes.
	chatEngineRevision = "2"
	systemdSlice       = "/sys/fs/cgroup/system.slice"
	chatStopTimeout    = 20 * time.Second
	// The clouds' metadata services under IPv6. The usual one is metadataNetwork. Rented machines have a
	// list of their own, in internal/rootlessdocker/setup.sh.
	metadataIPv6 = "fd00:ec2::254 fd20:ce::254"
	// Entering a container's type is only allowed from this one, and only to files of this label.
	chatStarterLabel = "container_runtime_exec_t"
	chatFilesLabel   = "container_ro_file_t"
	// The chat's Docker sets up users and mounts of its own, which SELinux offers no narrower type for
	// without a change to the whole machine. What holds it are its user ids and what it sees.
	chatEngineContext = "system_u:system_r:spc_t:s0"
)

var lchown = os.Lchown // for a test without root

func chatUnit(workspaceID string) string {
	return chatUnitPrefix + strings.ToLower(workspaceID) + ".service"
}

func (l Layout) chatEngines() string { return filepath.Join(l.Root, "chat-engine") }

// ChatEngine has the programs of the chats' Docker, in a directory for each version (see Docker) and
// each way that prepareChatEngine prepared them. It is closed to this machine's users: some of these
// programs may do more than whoever starts them.
func (l Layout) ChatEngine(labels bool) string {
	name := filepath.Base(l.Docker()) + "-" + chatEngineRevision
	if labels {
		name += "-selinux"
	}
	return filepath.Join(l.chatEngines(), name)
}

func (l Layout) chatDockers() string { return filepath.Join(l.State(), "chat-docker") }

// ChatDocker has what one chat's Docker keeps: images, containers and volumes.
func (l Layout) ChatDocker(workspaceID string) string {
	return filepath.Join(l.chatDockers(), workspaceID)
}

// waitFor lets one process at a time go on, the service or a command of the owner, until done.
func (l Layout) waitFor(name string) (done func(), err error) {
	held, err := os.OpenFile(filepath.Join(l.State(), name), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(held.Fd()), syscall.LOCK_EX); err != nil {
		_ = held.Close()
		return nil, err
	}
	return func() { _ = held.Close() }, nil
}

// prepareChatEngine takes the programs out of the image. It is quick when they are there. Chats that start
// together and the owner's command wait for each other here.
func (l Layout) prepareChatEngine(ctx context.Context, labels bool) error {
	to := l.ChatEngine(labels)
	if exists(to) {
		return nil
	}
	done, err := l.waitFor("chat-engine.lock")
	if err != nil {
		return err
	}
	defer done()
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
	// Whatever this process makes files with, the chats' users must get in here. Nobody else gets this far.
	if err := os.Chmod(fresh, 0o755); err != nil {
		return err
	}
	if err := arrangeChatEngine(fresh); err != nil {
		return err
	}
	if err := closeToChats(fresh); err != nil {
		return err
	}
	if labels {
		if err := selinux.Chcon(fresh, "system_u:object_r:"+chatFilesLabel+":s0", true); err != nil {
			return fmt.Errorf("SELinux refused a label that a chat's own Docker needs: %w", err)
		}
	}
	return os.Rename(fresh, to)
}

// arrangeChatEngine puts what the service names (chatEngineArgs) in its place in the image.
func arrangeChatEngine(fresh string) error {
	sam := filepath.Join(fresh, filepath.Dir(chatengine.Inside))
	return errors.Join(os.MkdirAll(sam, 0o755), os.MkdirAll(filepath.Join(fresh, "engine"), 0o755), os.MkdirAll(filepath.Join(fresh, slotInside), 0o755),
		os.WriteFile(filepath.Join(fresh, chatengine.Inside), nil, 0o755), // something to mount SAM's program on
		os.Rename(filepath.Join(fresh, "usr/local/bin/rootlesskit"), filepath.Join(fresh, chatRootlessKit)),
		os.Chmod(sam, 0o755), os.Chmod(filepath.Join(fresh, "engine"), 0o755), os.Chmod(filepath.Join(fresh, slotInside), 0o755),
		os.Symlink(filepath.Base(chatengine.Inside), filepath.Join(sam, chatengine.PortProxy)))
}

// closeToChats takes the right to write from everyone but root. All chats see the same programs, and the
// image has folders that anyone may write to: a chat could leave something there for another. What the
// chat's Docker does write to, the service mounts for it (chatEngineArgs).
func closeToChats(root string) error {
	return filepath.WalkDir(root, func(path string, entry os.DirEntry, err error) error {
		if err != nil || entry.Type()&os.ModeSymlink != 0 {
			return err
		}
		info, err := entry.Info()
		if err != nil || info.Mode().Perm()&0o022 == 0 {
			return err
		}
		return os.Chmod(path, info.Mode()&^0o022)
	})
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
		if err := errors.Join(os.MkdirAll(folder, 0o700), lchown(folder, spec.FirstID, spec.FirstID)); err != nil {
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
	network, err := networkOf(ctx, container)
	if err != nil {
		return err
	}
	if err := command(ctx, "systemd-run", c.chatEngineArgs(spec, network)...); err != nil {
		// The reason may be that the time to start is over, so asking for it has a time of its own.
		ask, cancel := context.WithTimeout(context.WithoutCancel(ctx), containerQueryTimeout)
		defer cancel()
		why, _ := output(ask, "journalctl", "--unit", chatUnit(spec.WorkspaceID), "--lines", "15", "--output", "cat", "--no-pager")
		return fmt.Errorf("the chat's own Docker did not start: %w: %s", err, why)
	}
	return nil
}

// startOwnDocker leaves no agent running without Docker: that would count as a chat that started, and
// nothing would try again (settleSlot).
func (c containerLauncher) startOwnDocker(ctx context.Context, spec launchSpec, container string) error {
	err := c.startChatDocker(ctx, spec, container)
	if err == nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), containerRemoveTimeout)
	defer cancel()
	return errors.Join(err, stopChatDocker(ctx, spec.WorkspaceID), removeContainers(ctx, spec.WorkspaceID))
}

// lostOwnDocker says whether a chat's own Docker is not there. One that only restarts is.
func (c containerLauncher) lostOwnDocker(ctx context.Context, workspaceID string) (bool, error) {
	if first, err := c.layout.slotChatIDs(workspaceID); err != nil || first == 0 {
		return false, err
	}
	state, err := output(ctx, "systemctl", "show", "--property=LoadState", "--value", chatUnit(workspaceID))
	return state != "loaded", err
}

func (c containerLauncher) stopOwnDocker(ctx context.Context, workspaceID string) error {
	if first, err := c.layout.slotChatIDs(workspaceID); err != nil || first == 0 {
		return err
	}
	return stopChatDocker(ctx, workspaceID)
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
		"RootDirectory=" + c.layout.ChatEngine(c.selinux),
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
		// What newuidmap and newgidmap need. In its own user namespace the chat's Docker has all the others.
		"CapabilityBoundingSet=CAP_SETUID CAP_SETGID",
		"DevicePolicy=closed", "DeviceAllow=/dev/net/tun rw", "DeviceAllow=/dev/fuse rw",
		"IPAddressDeny=" + metadataNetwork + " " + strings.Join(otherMetadata, " ") + " " + metadataIPv6, // besides blockMetadata
		// Docker accounts for its containers below its own group, and all of it ends with the service.
		"Delegate=yes", "KillMode=control-group", "TimeoutStopSec=" + strconv.Itoa(int(chatStopTimeout.Seconds())),
		"TimeoutStartSec=" + strconv.Itoa(int(containerStartTimeout.Seconds())),
		"TasksMax=" + slotProcessLimit, "LimitNOFILE=1048576", "OOMScoreAdjust=500",
		// A container that runs out of its own memory must not end the whole Docker.
		"OOMPolicy=continue",
		"Restart=always", "RestartSec=5", "StartLimitIntervalSec=0",
	} {
		args = append(args, "--property="+property)
	}
	args = append(args, "--setenv=HOME=/engine", "--setenv=XDG_RUNTIME_DIR=/engine/run",
		"--setenv=PATH=/usr/local/bin:/usr/bin:/usr/sbin:/bin:/sbin", "--")
	if c.selinux {
		args = append(args, chatengine.Inside, chatengine.EnterCommand, chatEngineContext)
	}
	return slices.Concat(args, []string{chatRootlessKit, "--state-dir=" + chatengine.StateDir,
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

// removeChatDockers does that for every chat, when SAM leaves the machine. The caller deletes the files. It
// goes by the names SAM gave, so that nothing stays because someone changed what is reserved.
func removeChatDockers(ctx context.Context) error {
	if err := unlessNotLoaded(command(ctx, "systemctl", "stop", chatUnitPrefix+"*.service")); err != nil {
		return err
	}
	accounts, err := chatUsers()
	if err != nil {
		return err
	}
	for _, first := range accounts {
		if err := errors.Join(noChatProcesses(ctx, first), deleteChatUser(ctx, first)); err != nil {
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
