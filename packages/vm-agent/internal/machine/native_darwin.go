package machine

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
)

// userLauncher runs a slot as its own hidden macOS user, alone in its own group. There is no Seatbelt
// sandbox around it: Xcode runs every Swift macro, #Preview and @Observable included, in a sandbox of
// its own, and macOS refuses a sandbox inside a sandbox. The group must not be staff, which can open
// the home folder of everyone who uses the Mac.
type userLauncher struct{ layout Layout }

func newNativeLauncher(layout Layout) launcher { return userLauncher{layout} }

const firstSlotUID = 5200

func slotUser(index int) string { return fmt.Sprintf("_samws%d", index) }

func deleteSlotUser(ctx context.Context, name string) error {
	return errors.Join(command(ctx, "/usr/bin/dscl", ".", "-delete", "/Users/"+name),
		command(ctx, "/usr/bin/dscl", ".", "-delete", "/Groups/"+name))
}

// xcrunCache holds Apple's lookup of its own tools. /usr/bin/git and the other tools in /usr/bin ask
// xcrun first, and for a user without this cache that takes 20 to 35 seconds, so the machine does it
// once and every new workspace gets a copy.
func (l Layout) xcrunCache() string { return filepath.Join(l.State(), "xcrun") }

func warmPlatform(ctx context.Context, layout Layout) error {
	// Built beside the old one: Xcode may have been updated since, and workspaces may be starting.
	fresh := layout.xcrunCache() + ".new"
	if err := os.RemoveAll(fresh); err != nil {
		return err
	}
	if err := os.MkdirAll(fresh, 0o700); err != nil {
		return err
	}
	for _, tool := range []string{"git", "clang", "swift", "xcodebuild", "simctl"} {
		cmd := exec.CommandContext(ctx, "/usr/bin/xcrun", "--find", tool)
		cmd.Env = []string{"TMPDIR=" + fresh, "PATH=/usr/bin:/bin:/usr/sbin:/sbin", "HOME=" + fresh}
		if out, err := cmd.CombinedOutput(); err != nil {
			return fmt.Errorf("xcrun --find %s: %w: %s", tool, err, strings.TrimSpace(string(out)))
		}
	}
	if err := os.RemoveAll(layout.xcrunCache()); err != nil {
		return err
	}
	return os.Rename(fresh, layout.xcrunCache())
}

func (s userLauncher) Prepare(ctx context.Context, spec launchSpec) error {
	name := slotUser(spec.Index)
	if _, err := user.Lookup(name); err != nil {
		uid := strconv.Itoa(firstSlotUID + spec.Index)
		record := "/Users/" + name
		for _, args := range [][]string{
			{"-create", "/Groups/" + name, "PrimaryGroupID", uid},
			{"-create", record},
			{"-create", record, "UniqueID", uid},
			{"-create", record, "PrimaryGroupID", uid},
			{"-create", record, "UserShell", "/bin/zsh"},
			{"-create", record, "NFSHomeDirectory", filepath.Join(spec.Dir, "home")},
			{"-create", record, "IsHidden", "1"},
		} {
			if err := command(ctx, "/usr/bin/dscl", append([]string{"."}, args...)...); err != nil {
				return err
			}
		}
	}
	// The user is reused by later slots, so its home follows the slot.
	if err := command(ctx, "/usr/bin/dscl", ".", "-create", "/Users/"+name, "NFSHomeDirectory", filepath.Join(spec.Dir, "home")); err != nil {
		return err
	}
	cached, _ := filepath.Glob(filepath.Join(s.layout.xcrunCache(), "xcrun_db*"))
	for _, file := range cached {
		if err := command(ctx, "/bin/cp", file, filepath.Join(spec.Dir, "tmp", filepath.Base(file))); err != nil {
			return err
		}
	}
	return command(ctx, "/usr/sbin/chown", "-R", name+":"+name, spec.Dir)
}

func (s userLauncher) Start(ctx context.Context, spec launchSpec) error {
	if err := s.Stop(ctx, spec.WorkspaceID, spec.Index); err != nil {
		return err
	}
	cmd, err := s.asSlot(spec, spec.Binary, spec.Args...)
	if err != nil {
		return err
	}
	log, err := os.OpenFile(filepath.Join(s.layout.State(), "slots", spec.WorkspaceID+".log"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	defer log.Close()
	cmd.Stdout, cmd.Stderr = log, log
	if err := cmd.Start(); err != nil {
		return err
	}
	go func() { _ = cmd.Wait() }()
	return nil
}

// asSlot is a command that runs as the slot's user. It is not bound to a
// context: a slot must outlive the call that started it, and the supervisor.
func (s userLauncher) asSlot(spec launchSpec, name string, args ...string) (*exec.Cmd, error) {
	account, err := user.Lookup(slotUser(spec.Index))
	if err != nil {
		return nil, err
	}
	uid, uidErr := strconv.ParseUint(account.Uid, 10, 32)
	gid, gidErr := strconv.ParseUint(account.Gid, 10, 32)
	if uidErr != nil || gidErr != nil || uid == 0 {
		return nil, fmt.Errorf("unusable slot user %s", account.Username)
	}
	cmd := exec.Command(name, args...)
	cmd.Env, cmd.Dir = spec.Env, spec.Dir
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true, Credential: &syscall.Credential{Uid: uint32(uid), Gid: uint32(gid)}}
	return cmd, nil
}

// Stop ends everything the slot's user runs: macOS has no control groups, and an agent's children
// can leave its process group but not its user.
func (userLauncher) Stop(ctx context.Context, _ string, index int) error {
	name := slotUser(index)
	account, err := user.Lookup(name)
	if err != nil {
		return nil
	}
	for range 20 {
		_ = exec.CommandContext(ctx, "/usr/bin/pkill", "-KILL", "-U", account.Uid).Run()
		if out, _ := exec.CommandContext(ctx, "/usr/bin/pgrep", "-U", account.Uid).Output(); strings.TrimSpace(string(out)) == "" {
			return nil
		}
	}
	return fmt.Errorf("processes of %s are still running", name)
}

const serviceName = "org.simple-agent-manager.machine"

func servicePath() string { return filepath.Join("/Library/LaunchDaemons", serviceName+".plist") }

// AbandonProcessGroup lets slots keep running while the supervisor restarts for an update.
func serviceDefinition(layout Layout) string {
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>` + serviceName + `</string>
<key>ProgramArguments</key><array><string>` + layout.Binary() + `</string><string>machine</string><string>run</string><string>--root</string><string>` + layout.Root + `</string></array>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>AbandonProcessGroup</key><true/>
<key>StandardOutPath</key><string>` + layout.State() + `/machine.log</string>
<key>StandardErrorPath</key><string>` + layout.State() + `/machine.log</string>
</dict></plist>
`
}

func startService(ctx context.Context) error {
	_ = command(ctx, "/bin/launchctl", "bootout", "system/"+serviceName)
	return command(ctx, "/bin/launchctl", "bootstrap", "system", servicePath())
}

func stopService(ctx context.Context) error {
	return command(ctx, "/bin/launchctl", "bootout", "system/"+serviceName)
}
