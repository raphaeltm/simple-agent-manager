package machine

import (
	"context"
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/workspace/vm-agent/internal/acp"
	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/samtools"
)

const (
	// The same image a rented machine uses when a repository brings none.
	slotImage    = config.DefaultDevcontainerImage
	slotUserID   = 1000
	slotUserName = "node"
	// Docker for the containers an agent starts itself: 29.10.2-dind-rootless.
	innerDockerImage = "docker@sha256:e56c5ebc87cf108b571f65b11955793eeeda593c7ef40565e368a222c28f9ad9"
	machineLabel     = "sam.machine"
	dockerPlugins    = "/usr/local/libexec/docker/cli-plugins"
	// A cloud host's metadata service hands out that host's credentials to anything that asks.
	metadataNetwork        = "169.254.0.0/16"
	appArmorProfile        = "sam-inner-docker"
	appArmorProfilePath    = "/etc/apparmor.d/" + appArmorProfile
	appArmorProfileText    = "abi <abi/4.0>,\ninclude <tunables/global>\n\nprofile " + appArmorProfile + " " + chatRootlessKit + " flags=(unconfined) {\n  userns,\n}\n"
	warmContainer          = "sam-agents"
	dockerSecurityOption   = "--security-opt"
	dockerDropCapabilities = "--cap-drop"
	dockerProcessLimit     = "--pids-limit"

	// Where a slot sees its own directory. Snapshots expect attached files in it (snapshotAttachmentsDir).
	slotInside = "/workspaces"

	// More than a large build with a browser needs. A workspace that starts processes without end
	// fails by itself, not together with the owner's computer.
	slotProcessLimit = "8192"

	// Docker answers these within seconds. A stuck one must not hold a workspace's lock forever.
	containerStartTimeout  = 3 * time.Minute
	containerRemoveTimeout = 2 * time.Minute
	containerQueryTimeout  = 30 * time.Second
)

// containerLauncher runs a slot as two containers that share one private network:
//
//   - the workspace, as an ordinary container. The agent, Node and the coding agents come from the
//     machine, read-only, so nothing is built.
//   - Docker for the workspace's own containers, running without root rights on this machine. It
//     needs a looser system call filter, which is why the workspace does not run it itself. The
//     owner can choose a service with user ids of its own instead (chat_docker_engine.go).
//
// Neither gets this machine's Docker socket, its files, or a privileged container. The workspace
// has no way to become root: root in a container is this machine's root behind a few walls, and
// together with a second container that has looser ones it could step around them.
type containerLauncher struct {
	layout Layout
	// innerProfile is the AppArmor profile of the chat's Docker, in a second container or in a service of its own; empty without AppArmor.
	innerProfile string
	// selinux follows the Docker daemon, not the distribution or the host alone.
	selinux bool
	// ownDocker is whether a chat that begins now gets a Docker and user ids of its own
	// (chat_docker.go). Which kind an earlier chat has, its folder says.
	ownDocker bool
}

func newContainerLauncher(ctx context.Context, layout Layout) (launcher, error) {
	if _, err := output(ctx, "docker", "version", "--format", "{{.Server.Version}}"); err != nil {
		return nil, fmt.Errorf("SAM needs a running Docker on this machine (see https://docs.docker.com/engine/install/): %w", err)
	}
	for _, tool := range []string{"ip", "nsenter"} {
		if _, err := exec.LookPath(tool); err != nil {
			return nil, fmt.Errorf("the %q command is needed: %w", tool, err)
		}
	}
	for device, module := range map[string]string{"/dev/net/tun": "tun", "/dev/fuse": "fuse"} {
		if _, err := os.Stat(device); err != nil {
			if err := command(ctx, "modprobe", module); err != nil {
				return nil, fmt.Errorf("this system does not offer %s, which containers inside a workspace need: %w", device, err)
			}
		}
	}
	profile, err := loadInnerProfile(ctx)
	if err != nil {
		return nil, err
	}
	labels, err := dockerUsesSELinux(ctx)
	if err != nil {
		return nil, err
	}
	return containerLauncher{layout: layout, innerProfile: profile, selinux: labels, ownDocker: exists(layout.chatDockerSetting())}, nil
}

// loadInnerProfile returns the AppArmor profile for the inner Docker. Some systems (Ubuntu 23.10 and
// later) refuse user namespaces to every program without a profile that asks for them, so there
// SAM adds one that asks for that and restricts nothing else. The helper container is given it by name.
// A chat's own Docker gets it from the path of its program: since Ubuntu 26.04, a service that is not
// root and asks for a profile by name keeps the restriction.
func loadInnerProfile(ctx context.Context) (string, error) {
	if enabled, _ := os.ReadFile("/sys/module/apparmor/parameters/enabled"); strings.TrimSpace(string(enabled)) != "Y" {
		return "", nil
	}
	if restricted, _ := os.ReadFile("/proc/sys/kernel/apparmor_restrict_unprivileged_userns"); strings.TrimSpace(string(restricted)) != "1" {
		return "unconfined", nil
	}
	if err := os.WriteFile(appArmorProfilePath, []byte(appArmorProfileText), 0o644); err != nil {
		return "", err
	}
	return appArmorProfile, command(ctx, "apparmor_parser", "--replace", appArmorProfilePath)
}

func slotContainer(workspaceID string) string { return "sam-ws-" + strings.ToLower(workspaceID) }
func innerDocker(workspaceID string) string   { return slotContainer(workspaceID) + "-docker" }

func (c containerLauncher) Prepare(_ context.Context, dir string) (place, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return place{}, err
	}
	first, err := chatIDs(dir)
	// The owner may have switched it off since this service started. Then it is off.
	if err == nil && first == 0 && c.ownDocker && exists(c.layout.chatDockerSetting()) {
		first, err = c.layout.claimChatIDs(dir)
	}
	return place{Dir: slotInside, UserID: first + slotUserID, Ports: containerPorts,
		Path: []string{filepath.Join(c.layout.Docker(), "bin")},
		Env:  []string{"DOCKER_HOST=" + innerDockerHost(slotInside), "LANG=C.UTF-8", ownNetworkEnv + "=true", "USER=" + slotUserName},
	}, err
}

func (c containerLauncher) Tools(ctx context.Context) error {
	if err := errors.Join(c.layout.installNode(ctx), c.layout.prepareDocker(ctx)); err != nil {
		return err
	}
	if reserved, err := reservedChatIDs(); err != nil || reserved == 0 {
		return err
	}
	return errors.Join(c.layout.removeLostChatDockers(ctx), c.layout.prepareChatEngine(ctx, c.selinux))
}

func (c containerLauncher) Warm(ctx context.Context, controlPlaneURL string) error {
	return c.warmShared(ctx, controlPlaneURL)
}

// ShieldsSecret: process 1 of the container is the agent binary's own init (SlotInitCommand), which
// is not readable by the chat's processes, and the slot's agent hardens itself before it starts any.
func (containerLauncher) ShieldsSecret() bool { return true }

func (c containerLauncher) Start(ctx context.Context, spec launchSpec) (address string, err error) {
	ctx, cancel := context.WithTimeout(ctx, containerStartTimeout)
	defer cancel()
	// A daemon reload can change its default profile after this launcher was admitted. Never
	// start the SELinux pair on a stale assumption about syscall or label confinement.
	labels, err := dockerUsesSELinux(ctx)
	if err != nil {
		return "", err
	}
	if labels != c.selinux {
		return "", errors.New("Docker's SELinux mode changed; restart the SAM machine service")
	}
	if spec.FirstID, err = c.layout.slotChatIDs(spec.WorkspaceID); err != nil {
		return "", err
	}
	if err := checkChatIDs(spec.FirstID); err != nil {
		return "", err
	}
	name := slotContainer(spec.WorkspaceID)
	if err := removeContainers(ctx, spec.WorkspaceID); err != nil {
		return "", err
	}
	if spec.FirstID != 0 {
		if err := errors.Join(stopChatDocker(ctx, spec.WorkspaceID), c.layout.writeChatAccounts(spec.WorkspaceID, spec.FirstID)); err != nil {
			return "", err
		}
	}
	if err := prepareNetwork(ctx, spec); err != nil {
		return "", err
	}
	start := func() error {
		return command(ctx, "docker", c.slotArgs(spec)...)
	}
	if c.selinux {
		err = c.layout.withContainerBinary(ctx, spec.Binary, start)
	} else {
		// Preserve existing machines' read-only bind when Docker does not
		// relabel it. No new privileged copy or path prerequisite is needed.
		err = start()
	}
	if err != nil {
		return "", err
	}
	if spec.Network != nil {
		pid, pidErr := output(ctx, "docker", "inspect", "--format", "{{.State.Pid}}", name)
		if pidErr != nil {
			return "", pidErr
		}
		ns, nsErr := startedNamespace(ctx, name, strings.TrimSpace(pid))
		if nsErr != nil {
			return "", nsErr
		}
		closeNetwork := spec.Network(ns)
		// err is the result: the deferred close sees what the start returns.
		defer func() {
			if err != nil {
				closeNetwork()
			}
		}()
		// The process inspected above may have ended and its PID gone to another process before its
		// namespace was read; the listeners would then sit in that process's network.
		if err := ns.Confirm(ctx, samtools.DockerInspector("docker"), name); err != nil {
			return "", fmt.Errorf("the workspace container changed while its SAM tools listeners opened: %w", err)
		}
	}
	// The workspace's agent waits for the last of these before it runs anything (awaitMetadataBlock).
	if err := blockMetadata(ctx, spec, name); err != nil {
		return "", err
	}
	if spec.FirstID != 0 {
		err = c.startOwnDocker(ctx, spec, name)
	} else {
		err = c.startInnerDocker(ctx, spec, name)
	}
	if err != nil {
		return "", err
	}
	address, err = c.Address(ctx, spec.WorkspaceID)
	if err == nil && address == "" {
		err = errors.New("the workspace container ended right after its start")
	}
	return address, err
}

func (c containerLauncher) startInnerDocker(ctx context.Context, spec launchSpec, name string) (err error) {
	level := ""
	if c.selinux {
		if level, err = slotSELinuxLevel(ctx, name); err != nil {
			return err
		}
	}
	return command(ctx, "docker", c.innerArgs(spec, level)...)
}

// slotArgs never names a path inside the slot's directory as a mount source: the slot can replace
// what is there with a link to anywhere on this machine.
func (c containerLauncher) slotArgs(spec launchSpec) []string {
	user, broker := spec.FirstID+slotUserID, c.layout.Run()
	if spec.FirstID != 0 {
		broker = c.layout.chatRun()
	}
	args := []string{"run", "--detach", "--name", slotContainer(spec.WorkspaceID), "--label", machineLabel,
		// Process 1 is the agent binary's own init (SlotInitCommand), not Docker's --init: it shares the
		// workspace's user and holds the slot's environment, so it must keep that environment unreadable.
		"--user", fmt.Sprintf("%d:%d", user, user),
		dockerDropCapabilities, "ALL", dockerSecurityOption, "no-new-privileges", dockerProcessLimit, slotProcessLimit,
		// The supervisor starts it again: Docker would do so without the metadata block.
		"--restart", "no",
		"--network", spec.network(),
		"--publish", "127.0.0.1::" + strconv.Itoa(slotIngressPort),
		// When memory runs out, workspaces go before the owner's own programs.
		"--oom-score-adj", "500",
		"--log-driver", "local",
		"--env-file", spec.EnvFile,
		"--volume", spec.Dir + ":" + slotInside,
		"--volume", broker + ":" + c.layout.Run() + ":ro",
		"--volume", filepath.Join(c.layout.Docker(), "cli-plugins") + ":" + dockerPlugins + ":ro",
		"--workdir", slotInside}
	binary := spec.Binary
	if c.selinux {
		binary = c.layout.containerBinary()
	}
	args = append(args, "--volume", binary+":"+spec.Binary+":ro")
	for _, shared := range []string{c.layout.Node(), c.layout.Agents(), c.layout.Docker(), acp.SharedCodexRuntimeRoot} {
		args = append(args, "--volume", shared+":"+shared+":ro")
	}
	if spec.FirstID != 0 { // the image knows only its own users
		for _, file := range []string{"passwd", "group"} {
			args = append(args, "--volume", filepath.Join(c.layout.ChatDocker(spec.WorkspaceID), "agent-"+file)+":/etc/"+file+":ro")
		}
	}
	if c.selinux {
		// Both ends of the private Docker socket need the same confined type. Unlike the helper,
		// the workspace retains the built-in seccomp profile, no devices, zero caps and NNP.
		args = append(args, dockerSecurityOption, "label=type:container_userns_t")
	}
	return sharedSELinuxMounts(append(args, "--entrypoint", spec.Binary, slotImage, SlotInitCommand), c.selinux)
}

func (c containerLauncher) innerArgs(spec launchSpec, level string) []string {
	args := []string{"run", "--detach", "--name", innerDocker(spec.WorkspaceID), "--label", machineLabel,
		"--restart", "unless-stopped",
		"--network", "container:" + slotContainer(spec.WorkspaceID),
		"--oom-score-adj", "500",
		"--log-driver", "local",
		dockerSecurityOption, "seccomp=unconfined", dockerSecurityOption, "systempaths=unconfined",
		// What rootless Docker needs to give its containers their own user ids, and nothing else.
		dockerDropCapabilities, "ALL", "--cap-add", "SETUID", "--cap-add", "SETGID", dockerProcessLimit, slotProcessLimit,
		"--device", "/dev/net/tun", "--device", "/dev/fuse",
		"--volume", spec.Dir + ":" + slotInside,
		"--mount", "type=volume,source=" + innerDocker(spec.WorkspaceID) +
			",target=/home/rootless/.local/share/docker,volume-label=" + machineLabel,
		"--env", "DOCKER_TLS_CERTDIR="}
	if c.innerProfile != "" {
		args = append(args, dockerSecurityOption, "apparmor="+c.innerProfile)
	}
	if c.selinux {
		// The installed rootless policy permits proc mounts and keeps MCS confinement. Initial
		// host-namespace kernel capabilities stay bounded to SETUID/GID, independently of MAC.
		args = append(args, dockerSecurityOption, "label=type:container_userns_t")
	}
	if level != "" {
		args = append(args, dockerSecurityOption, "label=level:"+level)
	}
	// Known Linux limit: inherited read-only sysfs prevents privileged nested starts.
	// Keep it read-only; follow-up: 01MB1WQEHSY8DG1F9T2EW3V88P.
	if c.selinux {
		// Reuse the helper's read-only cgroup subtree instead of asking the confined inner
		// runtime to mount a new cgroup filesystem. "host" here is this explicitly private
		// helper namespace, never the machine's namespace.
		args = append(args, "--cgroupns=private")
		return sharedSELinuxMounts(append(args, innerDockerImage, "dockerd", "--host="+innerDockerHost(slotInside), "--default-cgroupns-mode=host"), true)
	}
	return sharedSELinuxMounts(append(args, innerDockerImage, "dockerd", "--host="+innerDockerHost(slotInside)), c.selinux)
}

func innerDockerHost(inside string) string {
	return "unix://" + filepath.Join(inside, "run", "docker.sock")
}

// Dial needs no check: Docker keeps the port for as long as the container has it.
func (containerLauncher) Dial(ctx context.Context, address string) (net.Conn, error) {
	return (&net.Dialer{}).DialContext(ctx, "tcp", address)
}

// Address is empty for a chat whose own Docker is not there, so that the chat starts again with it. One
// that only restarts is there.
func (c containerLauncher) Address(ctx context.Context, workspaceID string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, containerQueryTimeout)
	defer cancel()
	if lost, err := c.lostOwnDocker(ctx, workspaceID); err != nil || lost {
		return "", err
	}
	out, err := output(ctx, "docker", "port", slotContainer(workspaceID), strconv.Itoa(slotIngressPort)+"/tcp")
	if err != nil {
		if isMissing(err) || strings.Contains(strings.ToLower(err.Error()), "no public port") {
			return "", nil
		}
		return "", err
	}
	address, _, _ := strings.Cut(out, "\n")
	return address, nil
}

func removeContainers(ctx context.Context, workspaceID string) error {
	var failed error
	for _, name := range []string{innerDocker(workspaceID), slotContainer(workspaceID)} {
		failed = errors.Join(failed, unlessMissing(command(ctx, "docker", "rm", "--force", "--volumes", name)))
	}
	return failed
}

func (c containerLauncher) Stop(ctx context.Context, workspaceID string) error {
	ctx, cancel := context.WithTimeout(ctx, containerRemoveTimeout)
	defer cancel()
	// The workspace first: it may still be using its containers.
	return errors.Join(
		unlessMissing(command(ctx, "docker", "stop", slotContainer(workspaceID))),
		unlessMissing(command(ctx, "docker", "stop", innerDocker(workspaceID))),
		c.stopOwnDocker(ctx, workspaceID))
}

func (c containerLauncher) Remove(ctx context.Context, workspaceID string) error {
	ctx, cancel := context.WithTimeout(ctx, containerRemoveTimeout)
	defer cancel()
	if err := removeContainers(ctx, workspaceID); err != nil {
		return err
	}
	if err := c.layout.removeChatDocker(ctx, workspaceID); err != nil {
		return err
	}
	return errors.Join(
		unlessMissing(command(ctx, "docker", "volume", "rm", innerDocker(workspaceID))),
		unlessMissing(command(ctx, "docker", "network", "rm", slotContainer(workspaceID))),
		unlessMissing(command(ctx, "docker", "network", "rm", ownNetwork(workspaceID))))
}

func (containerLauncher) RemoveAll(ctx context.Context) error {
	for _, kind := range []struct{ list, remove []string }{
		{[]string{"ps", "--all", "--quiet"}, []string{"rm", "--force", "--volumes"}},
		{[]string{"volume", "ls", "--quiet"}, []string{"volume", "rm"}},
		{[]string{"network", "ls", "--quiet"}, []string{"network", "rm"}},
	} {
		found, err := output(ctx, "docker", append(kind.list, "--filter", "label="+machineLabel)...)
		if err != nil {
			return err
		}
		if names := strings.Fields(found); len(names) > 0 {
			if err := command(ctx, "docker", append(kind.remove, names...)...); err != nil {
				return err
			}
		}
	}
	// Another program on this machine may use the same images; Docker then keeps them.
	_ = command(ctx, "docker", "image", "rm", slotImage, innerDockerImage)
	if _, err := os.Stat(appArmorProfilePath); err != nil {
		return nil
	}
	return errors.Join(command(ctx, "apparmor_parser", "--remove", appArmorProfilePath), os.Remove(appArmorProfilePath))
}

var missing = regexp.MustCompile(`no such (container|volume|network)|network \S+ not found`)

// isMissing reports whether Docker itself answered that the thing does not exist. A machine without
// a docker command, or a daemon that is away, says nothing about that.
func isMissing(err error) bool {
	var ended *exec.ExitError
	return errors.As(err, &ended) && missing.MatchString(strings.ToLower(err.Error()))
}

func unlessMissing(err error) error {
	if err != nil && isMissing(err) {
		return nil
	}
	return err
}

// prepareDocker fetches the images, and takes the Docker client for workspaces out of one of them.
// It is quick when a machine already has them.
func (l Layout) prepareDocker(ctx context.Context) error {
	for _, image := range []string{slotImage, innerDockerImage} {
		if command(ctx, "docker", "image", "inspect", image) == nil {
			continue
		}
		if err := command(ctx, "docker", "pull", "--quiet", image); err != nil {
			return err
		}
	}
	if _, err := os.Stat(filepath.Join(l.Docker(), "bin", "docker")); err == nil {
		return nil
	}
	fresh := l.Docker() + ".new"
	if err := errors.Join(os.RemoveAll(fresh), os.MkdirAll(filepath.Join(fresh, "bin"), 0o755)); err != nil {
		return err
	}
	const name = "sam-docker-client"
	if err := unlessMissing(command(ctx, "docker", "rm", "--force", name)); err != nil {
		return err
	}
	if err := command(ctx, "docker", "create", "--name", name, "--label", machineLabel, innerDockerImage); err != nil {
		return err
	}
	if err := errors.Join(
		command(ctx, "docker", "cp", name+":/usr/local/bin/docker", filepath.Join(fresh, "bin", "docker")),
		command(ctx, "docker", "cp", name+":"+dockerPlugins, filepath.Join(fresh, "cli-plugins")),
		command(ctx, "docker", "rm", "--force", "--volumes", name)); err != nil {
		return err
	}
	return os.Rename(fresh, l.Docker())
}

// warmShared installs the shared coding agents. Installing one runs its authors' scripts, so it
// happens in a container that can write only where the agents go.
func (c containerLauncher) warmShared(ctx context.Context, controlPlaneURL string) error {
	ctx, cancel := context.WithTimeout(ctx, warmTimeout)
	defer cancel()
	warm := func() error {
		if err := unlessMissing(command(ctx, "docker", "rm", "--force", warmContainer)); err != nil {
			return err
		}
		return command(ctx, "docker", c.warmArgs(controlPlaneURL)...)
	}
	if c.selinux {
		return c.layout.withWarmBinary(ctx, warm)
	}
	return warm()
}

func (c containerLauncher) warmArgs(controlPlaneURL string) []string {
	l := c.layout
	binary := l.Binary()
	if c.selinux {
		binary = l.warmBinary()
	}
	args := []string{"run", "--rm", "--name", warmContainer, "--label", machineLabel, "--log-driver", "none",
		// Root, so that the agents belong to root and no workspace can change them.
		"--user", "0:0", dockerDropCapabilities, "ALL", dockerSecurityOption, "no-new-privileges", dockerProcessLimit, slotProcessLimit,
		"--volume", binary + ":" + l.Binary() + ":ro", "--volume", l.Node() + ":" + l.Node() + ":ro",
		"--volume", l.Agents() + ":" + l.Agents(), "--volume", acp.SharedCodexRuntimeRoot + ":" + acp.SharedCodexRuntimeRoot,
		"--env", "HOME=/tmp/home", "--env", "NPM_CONFIG_PREFIX=" + l.Agents(), "--env", "NPM_CONFIG_CACHE=/tmp/npm",
		"--env", "PATH=" + filepath.Join(l.Agents(), "bin") + ":" + filepath.Join(l.Node(), "bin") + ":/usr/local/bin:/usr/bin:/bin"}
	return sharedSELinuxMounts(append(args, "--entrypoint", l.Binary(), slotImage, "machine", "warm", "--url", controlPlaneURL), c.selinux)
}
