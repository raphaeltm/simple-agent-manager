package machine

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
)

// sandboxLauncher runs a slot as its own hidden macOS user inside a Seatbelt sandbox. The user
// keeps slots apart; the sandbox keeps a slot out of the owner's files.
type sandboxLauncher struct{ layout Layout }

func newNativeLauncher(layout Layout) launcher { return sandboxLauncher{layout} }

const firstSlotUID = 5200

func slotUser(index int) string { return fmt.Sprintf("_samws%d", index) }

func deleteSlotUser(ctx context.Context, name string) error {
	return command(ctx, "/usr/bin/dscl", ".", "-delete", "/Users/"+name)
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

func (s sandboxLauncher) Prepare(ctx context.Context, spec launchSpec) error {
	name := slotUser(spec.Index)
	if _, err := user.Lookup(name); err != nil {
		uid := strconv.Itoa(firstSlotUID + spec.Index)
		record := "/Users/" + name
		for _, args := range [][]string{
			{"-create", record},
			{"-create", record, "UniqueID", uid},
			{"-create", record, "PrimaryGroupID", "20"}, // staff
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
	return command(ctx, "/usr/sbin/chown", "-R", name+":staff", spec.Dir)
}

// sandboxProfile starts from "allow": Xcode and the Simulator use too much of the system to list.
// It takes away writing outside the slot, and reading other people's homes and SAM's own state.
func (s sandboxLauncher) sandboxProfile(dir string) string {
	quote := strconv.Quote
	return `(version 1)
(allow default)
(deny file-write* (subpath "/"))
(allow file-write* (subpath ` + quote(dir) + `) (subpath "/private/tmp") (subpath "/private/var/folders") (regex #"^/dev/"))
(deny file-read* (subpath "/Users") (subpath ` + quote(s.layout.State()) + `))
(allow file-read-metadata (subpath "/Users"))
(allow file-read* (subpath "/Users/Shared"))
`
}

func (s sandboxLauncher) Start(ctx context.Context, spec launchSpec) error {
	if err := s.Stop(ctx, spec.WorkspaceID, spec.Index); err != nil {
		return err
	}
	cmd, err := s.confined(spec, spec.Binary, spec.Args...)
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

// confined is a command that runs as the slot's user inside its sandbox. It is not bound to a
// context: a slot must outlive the call that started it, and the supervisor.
func (s sandboxLauncher) confined(spec launchSpec, name string, args ...string) (*exec.Cmd, error) {
	account, err := user.Lookup(slotUser(spec.Index))
	if err != nil {
		return nil, err
	}
	uid, uidErr := strconv.ParseUint(account.Uid, 10, 32)
	gid, gidErr := strconv.ParseUint(account.Gid, 10, 32)
	if uidErr != nil || gidErr != nil || uid == 0 {
		return nil, fmt.Errorf("unusable slot user %s", account.Username)
	}
	cmd := exec.Command("/usr/bin/sandbox-exec", append([]string{"-p", s.sandboxProfile(spec.Dir), name}, args...)...)
	cmd.Env, cmd.Dir = spec.Env, spec.Dir
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true, Credential: &syscall.Credential{Uid: uint32(uid), Gid: uint32(gid)}}
	return cmd, nil
}

// Stop ends everything the slot's user runs: macOS has no control groups, and an agent's children
// can leave its process group but not its user.
func (sandboxLauncher) Stop(ctx context.Context, _ string, index int) error {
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
