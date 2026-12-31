package machine

// The owner's command that gives new chats a Docker and user ids of their own, or stops doing so.

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const (
	chatDockerCommand = "chat-docker"
	// Another version of this program answers chatDockerCheckCommand with the chatDockerVersion it knows.
	chatDockerCheckCommand = "chat-docker-check"
	chatDockerVersion      = 1
	// The first version this was tested with. Ubuntu 24.04 has it.
	chatDockerSystemd = 255
	chatDockerTrial   = "sam-chat-docker-trial"
	chatDockerAnswer  = 10 * time.Second
	chatDockerUsageOf = "usage: vm-agent machine chat-docker on | off | status"
)

func chatDockerSwitch(ctx context.Context, layout Layout, system string, args []string) error {
	if len(args) != 1 || (args[0] != "on" && args[0] != "off" && args[0] != "status") {
		return errors.New(chatDockerUsageOf)
	}
	if system != "linux" {
		return errors.New("this is only for Linux: on a Mac, every chat has a user of its own already")
	}
	if os.Geteuid() != 0 {
		return errors.New("run this with sudo")
	}
	if _, err := layout.loadIdentity(); err != nil {
		return fmt.Errorf("this machine is not registered with SAM: %w", err)
	}
	ctx, stop := signal.NotifyContext(ctx, syscall.SIGINT, syscall.SIGTERM, syscall.SIGHUP)
	defer stop()
	switch args[0] {
	case "on":
		return switchChatDockerOn(ctx, layout, func(ctx context.Context) error {
			if err := chatDockerMissing(ctx); err != nil {
				return err
			}
			l, err := newContainerLauncher(ctx, layout)
			if err != nil {
				return err
			}
			if err := layout.prepareDocker(ctx); err != nil {
				return err
			}
			// An update looks at what is reserved while it holds this too (keepsChatDocker).
			if err := layout.changeLock(func() error {
				if err := layout.staysWithChatDocker(ctx); err != nil {
					return err
				}
				return reserveChatIDs(ctx)
			}); err != nil {
				return err
			}
			if err := l.(containerLauncher).tryChatDocker(ctx); err != nil {
				return fmt.Errorf("a chat's own Docker does not work on this machine: %w", err)
			}
			return nil
		}, hostService().Start)
	case "off":
		return switchChatDockerOff(ctx, layout, hostService().Start)
	}
	with, without, err := layout.chatDockerCount()
	if err != nil {
		return err
	}
	state := "off"
	if exists(layout.chatDockerSetting()) {
		state = "on"
	}
	fmt.Printf("sam: a Docker of their own for new chats is %s. Chats here now: %d with, %d without.\n", state, with, without)
	return nil
}

// switchChatDockerOn makes the choice only once try has shown that the machine can do it. Where it is on
// already, the same steps repair what is missing for it.
func switchChatDockerOn(ctx context.Context, layout Layout, try, restartService func(context.Context) error) error {
	done, err := layout.oneChatDockerSwitch()
	if err != nil {
		return err
	}
	defer done()
	wasOn := exists(layout.chatDockerSetting())
	undo := func(why error, tellService func(context.Context) error) error {
		if wasOn {
			return why
		}
		if err := os.Remove(layout.chatDockerSetting()); err != nil && !errors.Is(err, os.ErrNotExist) {
			return errors.Join(why, err) // still on, so the ids must stay
		}
		rest := context.WithoutCancel(ctx)
		if err := tellService(rest); err != nil {
			return errors.Join(why, err) // it may give ids to a new chat, so they must stay
		}
		_, err := layout.releaseUnusedChatIDs(rest)
		return errors.Join(why, err)
	}
	unaware := func(context.Context) error { return nil }
	if err := try(ctx); err != nil {
		return undo(err, unaware)
	}
	if err := writePrivate(layout.chatDockerSetting(), nil); err != nil {
		return undo(err, unaware)
	}
	// The service reads the choice when it starts. Chats that run go on meanwhile.
	if err := restartService(ctx); err != nil {
		// It may have read the choice before that failed, for example if the owner stopped this command.
		return undo(err, restartService)
	}
	_, without, err := layout.chatDockerCount()
	if err != nil {
		return err
	}
	fmt.Println("sam: every new chat now gets a Docker and user ids of its own.")
	if without > 0 {
		fmt.Printf("sam: %d chats that are here already keep what they have until they are deleted, also when they sleep and wake.\n", without)
	}
	return nil
}

func switchChatDockerOff(ctx context.Context, layout Layout, restartService func(context.Context) error) error {
	done, err := layout.oneChatDockerSwitch()
	if err != nil {
		return err
	}
	defer done()
	if err := os.Remove(layout.chatDockerSetting()); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err := restartService(ctx); err != nil {
		return err
	}
	fmt.Println("sam: new chats no longer get a Docker and user ids of their own.")
	if err := (containerLauncher{layout: layout}).removeTrial(ctx); err != nil {
		return err
	}
	with, err := layout.releaseUnusedChatIDs(ctx)
	if err == nil && with > 0 {
		fmt.Printf("sam: %d chats keep theirs until they are deleted. Run this again then to delete the %q account too.\n", with, chatAccount)
	}
	return err
}

// oneChatDockerSwitch lets one "on" or "off" run at a time, from its first step to its last: the setting may
// only be there while ids are reserved. It is not changeLock, which the service would wait for meanwhile.
func (l Layout) oneChatDockerSwitch() (done func(), err error) {
	held, err := os.OpenFile(filepath.Join(l.State(), "chat-docker.held"), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(held.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		_ = held.Close()
		if errors.Is(err, syscall.EWOULDBLOCK) {
			return nil, errors.New("this is being switched on or off already: try again when that is done")
		}
		return nil, err
	}
	return func() { _ = held.Close() }, nil
}

// releaseUnusedChatIDs undoes what chats need on the machine once no chat has it, and says how many do.
func (l Layout) releaseUnusedChatIDs(ctx context.Context) (with int, err error) {
	done, err := l.waitFor(chatIDsLock)
	if err != nil {
		return 0, err
	}
	defer done()
	if with, _, err = l.chatDockerCount(); err != nil || with > 0 {
		return with, err
	}
	return 0, errors.Join(removeChatDockers(ctx), os.RemoveAll(l.chatEngines()), os.RemoveAll(l.chatDockers()))
}

// chatDockerCount counts the chats on this machine, also sleeping ones.
func (l Layout) chatDockerCount() (with, without int, err error) {
	folders, err := os.ReadDir(l.Slots())
	if err != nil {
		return 0, 0, err
	}
	for _, folder := range folders {
		first, err := l.slotChatIDs(folder.Name())
		if err != nil {
			return 0, 0, err
		}
		if first != 0 {
			with++
		} else {
			without++
		}
	}
	return with, without, nil
}

var chatDevices = map[string]string{"/dev/net/tun": "its containers' network", "/dev/fuse": "their files"}

// chatDockerMissing says everything that this machine lacks for it, not only the first.
func chatDockerMissing(ctx context.Context) error {
	var missing []error
	for _, tool := range []string{"systemctl", "systemd-run", "journalctl", "useradd", "usermod", "userdel", "groupadd", "groupdel", "tar"} {
		if _, err := exec.LookPath(tool); err != nil {
			missing = append(missing, fmt.Errorf("the %q command", tool))
		}
	}
	answer, _ := output(ctx, "systemctl", "--version")
	if version := systemdVersion(answer); version < chatDockerSystemd {
		missing = append(missing, fmt.Errorf("systemd %d or later (this is %d)", chatDockerSystemd, version))
	}
	if !exists("/sys/fs/cgroup/cgroup.controllers") {
		missing = append(missing, errors.New("control groups version 2 only (a kernel setting)"))
	}
	if most, err := os.ReadFile("/proc/sys/user/max_user_namespaces"); err != nil || strings.TrimSpace(string(most)) == "0" {
		missing = append(missing, errors.New("user namespaces (the kernel setting user.max_user_namespaces is 0)"))
	}
	for device, purpose := range chatDevices {
		if !exists(device) {
			missing = append(missing, fmt.Errorf("%s, for %s (a kernel module)", device, purpose))
		}
	}
	if err := onlyLocalAccounts(); err != nil {
		missing = append(missing, err)
	}
	if len(missing) > 0 {
		return fmt.Errorf("this machine lacks what a chat's own Docker needs, so nothing was changed:\n%w", errors.Join(missing...))
	}
	return nil
}

// nameServices says where a machine's accounts come from. Fedora names SSSD there also when nobody set it up.
var nameServices, sssdSettings = "/etc/nsswitch.conf", []string{"/etc/sssd/sssd.conf", "/etc/sssd/conf.d/*.conf"}

func onlyLocalAccounts() error {
	services := directoryServices(nameServices)
	if len(services) == 0 {
		return nil
	}
	return fmt.Errorf("accounts in its own files only: it also has them from %s, where SAM cannot see which user ids are taken", strings.Join(services, ", "))
}

// nameServiceAction is what a machine does after a service answered, such as "[SUCCESS=merge]".
var nameServiceAction = regexp.MustCompile(`\[[^\]]*\]`)

// directoryServices lists the services besides this machine's own files that give it accounts.
func directoryServices(file string) []string {
	raw, err := os.ReadFile(file)
	if errors.Is(err, os.ErrNotExist) {
		return nil // then there are only the files
	}
	if err != nil {
		return []string{file + ", which cannot be read"}
	}
	var found []string
	for line := range strings.Lines(string(raw)) {
		line, _, _ = strings.Cut(line, "#")
		database, services, _ := strings.Cut(line, ":")
		if database = strings.TrimSpace(database); database != "passwd" && database != "group" && database != "subid" {
			continue
		}
		for _, service := range strings.Fields(nameServiceAction.ReplaceAllString(services, " ")) {
			switch service {
			case "files", "systemd":
				continue
			case "sss":
				if !slices.ContainsFunc(sssdSettings, func(pattern string) bool {
					files, _ := filepath.Glob(pattern)
					return len(files) > 0
				}) {
					continue
				}
			}
			if !slices.Contains(found, service) {
				found = append(found, service)
			}
		}
	}
	return found
}

// systemdVersion reads "systemd 255 (255.4-1ubuntu8)".
func systemdVersion(answer string) int {
	fields := strings.Fields(answer)
	if len(fields) < 2 || fields[0] != "systemd" {
		return 0
	}
	number, _, _ := strings.Cut(fields[1], ".")
	version, _ := strconv.Atoi(number)
	return version
}

// removeTrial removes what tryChatDocker made, also if that was cut off.
func (c containerLauncher) removeTrial(ctx context.Context) error {
	dir := c.layout.SlotDir(chatDockerTrial)
	if !exists(dir) {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), containerRemoveTimeout)
	defer cancel()
	if err := c.Remove(ctx, chatDockerTrial); err != nil {
		return err
	}
	return os.RemoveAll(dir)
}

// tryChatDocker starts a Docker as a chat would get it and asks it something. Whether a machine allows
// all it needs, only that shows.
func (c containerLauncher) tryChatDocker(ctx context.Context) (err error) {
	id := chatDockerTrial
	dir := c.layout.SlotDir(id)
	if err := c.removeTrial(ctx); err != nil { // an earlier one
		return err
	}
	defer func() { err = errors.Join(err, c.removeTrial(ctx)) }()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	first, err := c.layout.claimChatIDs(dir)
	if err != nil {
		return err
	}
	user := first + slotUserID
	run := filepath.Join(dir, "run")
	if err := errors.Join(os.Mkdir(run, 0o700), os.Lchown(run, user, user)); err != nil {
		return err
	}
	name := slotContainer(id)
	spec := launchSpec{WorkspaceID: id, Binary: c.layout.Binary(), Dir: dir, FirstID: first}
	if err := prepareNetwork(ctx, spec); err != nil {
		return err
	}
	if err := command(ctx, "docker", "run", "--detach", "--name", name, "--label", machineLabel, "--network", spec.network(), "--restart", "no",
		"--user", fmt.Sprintf("%d:%d", user, user), dockerDropCapabilities, "ALL", dockerSecurityOption, "no-new-privileges",
		"--entrypoint", "/bin/sleep", slotImage, "infinity"); err != nil {
		return err
	}
	if err := errors.Join(blockMetadata(ctx, spec, name), c.layout.writeChatAccounts(id, first)); err != nil {
		return err
	}
	if err := c.startChatDocker(ctx, spec, name); err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, chatDockerAnswer)
	defer cancel()
	return command(ctx, "docker", "--host", "unix://"+filepath.Join(run, "docker.sock"), "version")
}

// keepsChatDocker refuses a version of this program that does not know chats with a Docker of their own
// while this machine has reserved ids for them: it would go on with them as with other chats, and not end
// what runs of them.
func keepsChatDocker(ctx context.Context, next string) error {
	if reserved, err := reservedChatIDs(); err != nil || (reserved != 0 && !knowsChatDocker(ctx, next)) {
		return errors.Join(err, errors.New("it does not know the chats here that have a Docker of their own"))
	}
	return nil
}

func knowsChatDocker(ctx context.Context, program string) bool {
	answer, err := output(ctx, program, "machine", chatDockerCheckCommand)
	version, _ := strconv.Atoi(answer)
	return err == nil && version >= chatDockerVersion
}

// staysWithChatDocker is staysLocked for this setting.
func (l Layout) staysWithChatDocker(ctx context.Context) error {
	for _, program := range []string{l.Binary(), l.previousBinary()} {
		if exists(program) && !knowsChatDocker(ctx, program) {
			return errors.New("SAM's program on this machine is being updated: try again in 10 minutes")
		}
	}
	return nil
}
