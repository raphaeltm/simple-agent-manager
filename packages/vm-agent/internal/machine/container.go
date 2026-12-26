package machine

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/workspace/vm-agent/internal/acp"
	"github.com/workspace/vm-agent/internal/config"
)

const (
	// The same image a rented machine uses when a repository brings none. Its user 1000 has sudo.
	slotImage    = config.DefaultDevcontainerImage
	slotUserID   = 1000
	slotUserName = "node"
	// Docker for the containers an agent starts itself: 29.10.2-dind-rootless.
	innerDockerImage = "docker@sha256:e56c5ebc87cf108b571f65b11955793eeeda593c7ef40565e368a222c28f9ad9"
	machineLabel     = "sam.machine"
	dockerPlugins    = "/usr/local/libexec/docker/cli-plugins"
	// A cloud host's metadata service hands out that host's credentials to anything that asks.
	metadataNetwork     = "169.254.0.0/16"
	appArmorProfile     = "sam-inner-docker"
	appArmorProfilePath = "/etc/apparmor.d/" + appArmorProfile
)

// containerLauncher runs a slot as two containers that share one private network:
//
//   - the workspace, as an ordinary container. The agent, Node and the coding agents come from the
//     machine, read-only, so nothing is built.
//   - Docker for the workspace's own containers, running without root rights on this machine. It
//     needs a looser system call filter, which is why the workspace does not run it itself.
//
// Neither gets this machine's Docker socket, its files, or a privileged container.
type containerLauncher struct {
	layout Layout
	// innerProfile is the AppArmor profile of the second container; empty without AppArmor.
	innerProfile string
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
	return containerLauncher{layout: layout, innerProfile: profile}, nil
}

// loadInnerProfile returns the AppArmor profile for the inner Docker. Some systems (Ubuntu 23.10 and
// later) refuse user namespaces to every program without a profile that asks for them, so there
// SAM adds one that asks for that and restricts nothing else.
func loadInnerProfile(ctx context.Context) (string, error) {
	if enabled, _ := os.ReadFile("/sys/module/apparmor/parameters/enabled"); strings.TrimSpace(string(enabled)) != "Y" {
		return "", nil
	}
	if restricted, _ := os.ReadFile("/proc/sys/kernel/apparmor_restrict_unprivileged_userns"); strings.TrimSpace(string(restricted)) != "1" {
		return "unconfined", nil
	}
	profile := "abi <abi/4.0>,\ninclude <tunables/global>\n\nprofile " + appArmorProfile + " flags=(unconfined) {\n  userns,\n}\n"
	if err := os.WriteFile(appArmorProfilePath, []byte(profile), 0o644); err != nil {
		return "", err
	}
	return appArmorProfile, command(ctx, "apparmor_parser", "--replace", appArmorProfilePath)
}

func slotContainer(workspaceID string) string { return "sam-ws-" + strings.ToLower(workspaceID) }
func innerDocker(workspaceID string) string   { return slotContainer(workspaceID) + "-docker" }

func (c containerLauncher) Start(ctx context.Context, spec launchSpec) (string, error) {
	name := slotContainer(spec.WorkspaceID)
	if err := removeContainers(ctx, spec.WorkspaceID); err != nil {
		return "", err
	}
	if err := command(ctx, "docker", "network", "inspect", name); err != nil {
		if err := command(ctx, "docker", "network", "create", "--label", machineLabel, name); err != nil {
			return "", err
		}
	}
	if err := command(ctx, "docker", c.slotArgs(spec)...); err != nil {
		return "", err
	}
	// The workspace's agent waits for this route before it runs anything (awaitMetadataBlock).
	pid, err := output(ctx, "docker", "inspect", "--format", "{{.State.Pid}}", name)
	if err != nil {
		return "", err
	}
	if err := command(ctx, "nsenter", "--target", pid, "--net", "ip", "route", "add", "unreachable", metadataNetwork); err != nil {
		return "", err
	}
	if err := command(ctx, "docker", c.innerArgs(spec)...); err != nil {
		return "", err
	}
	address, err := c.Address(ctx, spec.WorkspaceID)
	if err == nil && address == "" {
		err = errors.New("the workspace container ended right after its start")
	}
	return address, err
}

// slotArgs never names a path inside the slot's directory as a mount source: the slot can replace
// what is there with a link to anywhere on this machine.
func (c containerLauncher) slotArgs(spec launchSpec) []string {
	args := []string{"run", "--detach", "--name", slotContainer(spec.WorkspaceID), "--label", machineLabel,
		"--init", "--user", fmt.Sprintf("%d:%d", slotUserID, slotUserID),
		// The supervisor starts it again: Docker would do so without the metadata block.
		"--restart", "no",
		"--network", slotContainer(spec.WorkspaceID),
		"--publish", "127.0.0.1::" + strconv.Itoa(slotIngressPort),
		// When memory runs out, workspaces go before the owner's own programs.
		"--oom-score-adj", "500",
		"--log-driver", "local",
		"--env-file", spec.EnvFile, "--env", "SAM_SLOT_AWAIT_METADATA_BLOCK=true", "--env", "USER=" + slotUserName,
		"--volume", spec.Dir + ":" + spec.Dir,
		"--volume", c.layout.Run() + ":" + c.layout.Run() + ":ro",
		"--volume", filepath.Join(c.layout.Docker(), "cli-plugins") + ":" + dockerPlugins + ":ro",
		"--workdir", spec.Dir}
	for _, shared := range []string{spec.Binary, c.layout.Node(), c.layout.Agents(), c.layout.Docker(), acp.SharedCodexRuntimeRoot} {
		args = append(args, "--volume", shared+":"+shared+":ro")
	}
	return append(args, "--entrypoint", spec.Binary, slotImage)
}

func (c containerLauncher) innerArgs(spec launchSpec) []string {
	args := []string{"run", "--detach", "--name", innerDocker(spec.WorkspaceID), "--label", machineLabel,
		"--restart", "unless-stopped",
		"--network", "container:" + slotContainer(spec.WorkspaceID),
		"--oom-score-adj", "500",
		"--log-driver", "local",
		"--security-opt", "seccomp=unconfined", "--security-opt", "systempaths=unconfined",
		"--device", "/dev/net/tun", "--device", "/dev/fuse",
		"--volume", spec.Dir + ":" + spec.Dir,
		"--mount", "type=volume,source=" + innerDocker(spec.WorkspaceID) +
			",target=/home/rootless/.local/share/docker,volume-label=" + machineLabel,
		"--env", "DOCKER_TLS_CERTDIR="}
	if c.innerProfile != "" {
		args = append(args, "--security-opt", "apparmor="+c.innerProfile)
	}
	return append(args, innerDockerImage, "dockerd", "--host="+innerDockerHost(spec.Dir))
}

func innerDockerHost(slotDir string) string {
	return "unix://" + filepath.Join(slotDir, "run", "docker.sock")
}

func (containerLauncher) Address(ctx context.Context, workspaceID string) (string, error) {
	out, err := output(ctx, "docker", "port", slotContainer(workspaceID), strconv.Itoa(slotIngressPort)+"/tcp")
	if err != nil {
		if isMissing(err) || strings.Contains(err.Error(), "no public port") {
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

func (containerLauncher) Remove(ctx context.Context, workspaceID string) error {
	if err := removeContainers(ctx, workspaceID); err != nil {
		return err
	}
	return errors.Join(
		unlessMissing(command(ctx, "docker", "volume", "rm", innerDocker(workspaceID))),
		unlessMissing(command(ctx, "docker", "network", "rm", slotContainer(workspaceID))))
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

func isMissing(err error) bool {
	text := strings.ToLower(err.Error())
	return strings.Contains(text, "no such ") || strings.Contains(text, "not found")
}

func unlessMissing(err error) error {
	if err != nil && isMissing(err) {
		return nil
	}
	return err
}

// prepareDocker fetches the images, and takes the Docker client for workspaces out of one of them.
func (l Layout) prepareDocker(ctx context.Context) error {
	for _, image := range []string{slotImage, innerDockerImage} {
		if command(ctx, "docker", "image", "inspect", image) == nil {
			continue
		}
		if err := command(ctx, "docker", "pull", "--quiet", image); err != nil {
			return err
		}
	}
	source := filepath.Join(l.Docker(), "image")
	if from, err := os.ReadFile(source); err == nil && string(from) == innerDockerImage {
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
	err := errors.Join(
		command(ctx, "docker", "cp", name+":/usr/local/bin/docker", filepath.Join(fresh, "bin", "docker")),
		command(ctx, "docker", "cp", name+":"+dockerPlugins, filepath.Join(fresh, "cli-plugins")),
		command(ctx, "docker", "rm", "--force", "--volumes", name))
	if err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(fresh, "image"), []byte(innerDockerImage), 0o644); err != nil {
		return err
	}
	// Running workspaces keep the directory they mounted.
	if err := os.RemoveAll(l.Docker()); err != nil {
		return err
	}
	return os.Rename(fresh, l.Docker())
}
