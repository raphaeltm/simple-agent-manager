package machine

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"net"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const (
	accountPrefix = "_samws"
	// What macOS records as the home of the user that installs. Nothing is ever there.
	noHome      = "/var/empty"
	firstUserID = 5200
	firstPort   = 18200
	// Far more than a Mac can run. The user ids and ports of all of them are SAM's.
	accountLimit = 1000
	// The coding agents are installed as this user, which then has nothing left running.
	installerNumber = accountLimit

	slotLogLimit = 20 << 20
	killAttempts = 50
	killPause    = 100 * time.Millisecond
	shareTimeout = 10 * time.Second
	// The packet filter's rules below com.apple are read by the rules every Mac has.
	filterAnchor = "com.apple/org.simple-agent-manager"
)

// sharedFolders are the places on every Mac where a chat can put files. Two more look open to everybody,
// but macOS keeps out what a service starts: /Library/AppStore and /Library/Preferences/Audio/Data.
var sharedFolders = []string{"/private/tmp", "/private/var/tmp", "/Users/Shared", "/Library/Caches"}

// accountLauncher runs a slot on a Mac as a hidden user of its own, alone in its own group, because
// apps for Apple's devices cannot be built in a container. There is no Seatbelt sandbox around it:
// Xcode runs every Swift macro, #Preview and @Observable included, in a sandbox of its own, and
// macOS refuses a sandbox inside a sandbox. The group must not be staff, which can open the home
// folder of everyone who uses the Mac.
//
// A chat keeps one number for as long as its files are here. Its user, its folder and its ports
// follow from that, so nothing changes for it when it wakes up in another slot: the slot's directory
// is a link to the chat's folder, and only the link gets another name.
//
// macOS lets a background service make a user, but not delete one, move its home, or delete some
// folders in there, unless the owner gives it "Full Disk Access". SAM does without that. A user that
// was made stays, without a process or a file of its last chat, for the next chat with its number.
// `machine uninstall`, which the owner runs, deletes them all.
type accountLauncher struct{ layout Layout }

func (l Layout) Chats() string { return filepath.Join(l.Root, "chats") }

// number is the folder that says that a chat has this number. The chat cannot reach it.
func (l Layout) number(number string) string { return filepath.Join(l.State(), "numbers", number) }

func newAccountLauncher(ctx context.Context, layout Layout) (launcher, error) {
	if err := command(ctx, "/usr/bin/xcode-select", "--print-path"); err != nil {
		return nil, errors.New("SAM needs Apple's developer tools on this Mac: install Xcode, or run `xcode-select --install`, and try again")
	}
	if _, err := os.Stat(layout.Root); err != nil {
		return accountLauncher{layout}, nil // nothing is installed yet: this only was the check
	}
	// Workspaces may pass through here to their own folder, and not see the others.
	if err := errors.Join(os.MkdirAll(layout.Chats(), 0o711), os.Chmod(layout.Chats(), 0o711)); err != nil {
		return nil, err
	}
	// A cloud host's metadata service hands out that host's credentials to anything that asks.
	rule := fmt.Sprintf("block return out quick from any to %s user %d >< %d\n", metadataNetwork, firstUserID-1, firstUserID+accountLimit+1)
	filter := exec.CommandContext(ctx, "/sbin/pfctl", "-a", filterAnchor, "-f", "-")
	filter.Stdin = strings.NewReader(rule)
	if out, err := filter.CombinedOutput(); err != nil {
		return nil, fmt.Errorf("close the metadata network to workspaces: %w: %s", err, strings.TrimSpace(string(out)))
	}
	return accountLauncher{layout}, command(ctx, "/sbin/pfctl", "-E")
}

func accountName(number int) string { return accountPrefix + strconv.Itoa(number) }

// number returns the chat's number for a slot's directory.
func (accountLauncher) number(slotDir string) (int, error) {
	folder, err := os.Readlink(slotDir)
	if err != nil {
		return 0, err
	}
	number, err := strconv.Atoi(filepath.Base(folder))
	if err != nil || number < 0 || number >= accountLimit {
		return 0, fmt.Errorf("unexpected workspace folder %q", folder)
	}
	return number, nil
}

func (a accountLauncher) Prepare(slotDir string) (place, error) {
	number, err := a.number(slotDir)
	if errors.Is(err, os.ErrNotExist) {
		number, err = a.claim(slotDir)
	}
	if err != nil {
		return place{}, err
	}
	name := accountName(number)
	dir := filepath.Join(a.layout.Chats(), strconv.Itoa(number))
	port := firstPort + 2*number
	return place{Dir: dir, UserID: firstUserID + number,
		Ports: slotPorts{Agent: port, Broker: port + 1},
		Path:  []string{"/opt/homebrew/bin"},
		// Tools such as XcodeGen refuse to run without a user name, and CocoaPods without a UTF-8
		// locale.
		Env: []string{"USER=" + name, "LOGNAME=" + name, "LANG=en_US.UTF-8", "TMPDIR=" + filepath.Join(dir, "run"),
			"VM_AGENT_TUNNEL_SOCKET=" + a.socket(number)},
	}, nil
}

// claim gives a new chat the lowest number that is free.
func (a accountLauncher) claim(slotDir string) (int, error) {
	if err := os.MkdirAll(a.layout.number(""), 0o700); err != nil {
		return 0, err
	}
	for number := range accountLimit {
		if foreign(number) {
			continue
		}
		name := strconv.Itoa(number)
		err := os.Mkdir(a.layout.number(name), 0o700)
		if errors.Is(err, os.ErrExist) {
			continue
		}
		if err != nil {
			return 0, err
		}
		folder := filepath.Join(a.layout.Chats(), name)
		if err := errors.Join(os.MkdirAll(folder, 0o700), os.Symlink(folder, slotDir)); err != nil {
			return 0, errors.Join(err, os.Remove(a.layout.number(name)))
		}
		return number, nil
	}
	return 0, errors.New("this Mac has no room for another workspace")
}

// foreign says whether somebody else on this Mac has the number's id, such as an account of a company.
func foreign(number int) bool {
	id := strconv.Itoa(firstUserID + number)
	owner, userErr := user.LookupId(id)
	group, groupErr := user.LookupGroupId(id)
	return (userErr == nil && owner.Username != accountName(number)) || (groupErr == nil && group.Name != accountName(number))
}

func (a accountLauncher) Tools(ctx context.Context) error {
	return errors.Join(a.layout.installNode(ctx), a.cacheTools(ctx))
}

// cacheTools has xcrun find what a workspace starts with. Apple's git and compilers ask xcrun first,
// which takes 13 to 35 seconds for a user it does not know, and keeps the answers per user.
func (a accountLauncher) cacheTools(ctx context.Context) error {
	for _, tool := range []string{"git", "clang", "swift", "xcodebuild", "simctl"} {
		// Without Xcode only the first three are there, and that is enough for much work.
		if err := command(ctx, "/usr/bin/xcrun", "--find", tool); err != nil && tool == "git" {
			return fmt.Errorf("find Apple's Git: %w", err)
		}
	}
	return nil
}

// userTools is the file with xcrun's answers for the user who asks.
const userTools = `"$(/usr/bin/getconf DARWIN_USER_TEMP_DIR)/xcrun_db"`

// shareTools gives a workspace the answers. It writes them itself: root would have to write to a
// place that the workspace can swap for another. Without them it only starts more slowly.
func (a accountLauncher) shareTools(ctx context.Context, number int) {
	answers, err := output(ctx, "/bin/sh", "-c", "/usr/bin/base64 -i "+userTools)
	write := a.as(number, "/bin/sh", "-c", "/bin/rm -rf "+userTools+" && /usr/bin/base64 -d > "+userTools)
	write.Stdin = strings.NewReader(answers)
	if err == nil {
		err = write.Start()
	}
	if err == nil {
		// The workspace may have put something there that takes no end.
		limit := time.AfterFunc(shareTimeout, func() { _ = syscall.Kill(-write.Process.Pid, syscall.SIGKILL) })
		err = write.Wait()
		limit.Stop()
	}
	if err != nil {
		slog.Warn("machine: this workspace has to look for Apple's tools itself", "error", err)
	}
}

// Warm runs the agents' own install scripts as a user that can write nowhere else, and then takes
// what they wrote away from it, so that no workspace can change them.
func (a accountLauncher) Warm(ctx context.Context, controlPlaneURL string) error {
	ctx, cancel := context.WithTimeout(ctx, warmTimeout)
	defer cancel()
	if foreign(installerNumber) {
		return errors.New("another account of this Mac has the user id that SAM installs agents with")
	}
	home := filepath.Join(a.layout.Root, "installer")
	if err := a.kill(ctx, installerNumber); err != nil { // of a service that ended halfway
		return err
	}
	if err := errors.Join(os.RemoveAll(home), os.MkdirAll(home, 0o700)); err != nil {
		return err
	}
	defer os.RemoveAll(home)
	// Programs are told their home. macOS is not, or it would guard that folder against deletion.
	if err := a.createAccount(ctx, installerNumber, noHome); err != nil {
		return err
	}
	owner := strconv.Itoa(firstUserID + installerNumber)
	if err := give(ctx, owner+":"+owner, home, a.layout.Agents()); err != nil {
		return err
	}
	install := a.as(installerNumber, a.layout.Binary(), "machine", "warm", "--url", controlPlaneURL)
	install.Dir = home
	install.Env = []string{"HOME=" + home, "TMPDIR=" + home, "NPM_CONFIG_PREFIX=" + a.layout.Agents(), "NPM_CONFIG_CACHE=" + filepath.Join(home, "npm"),
		"PATH=" + filepath.Join(a.layout.Agents(), "bin") + ":" + filepath.Join(a.layout.Node(), "bin") + ":/usr/bin:/bin:/usr/sbin:/sbin"}
	stop := context.AfterFunc(ctx, func() { _ = a.kill(context.WithoutCancel(ctx), installerNumber) })
	defer stop()
	out, err := install.CombinedOutput()
	if err != nil {
		err = fmt.Errorf("%w: %s", err, tail(strings.TrimSpace(string(out)), 500))
	}
	ending, cancelEnding := context.WithTimeout(context.WithoutCancel(ctx), containerRemoveTimeout)
	defer cancelEnding()
	return errors.Join(err, a.kill(ending, installerNumber), give(ending, "root:wheel", a.layout.Agents()))
}

// give hands folders over with all that is in them, but no file that has a second name. macOS lets
// everyone make another name for a file of root, and an install script that did would be given it.
func give(ctx context.Context, owner string, folders ...string) error {
	args := slices.Concat([]string{"-P"}, folders, []string{"(", "-type", "d", "-o", "-links", "1", ")", "-exec", "/usr/sbin/chown", "-h", owner, "{}", "+"})
	return command(ctx, "/usr/bin/find", args...)
}

func tail(text string, limit int) string { return text[max(0, len(text)-limit):] }

func dscl(ctx context.Context, args ...string) error {
	return command(ctx, "/usr/bin/dscl", append([]string{"."}, args...)...)
}

// record reads what macOS knows of a user or group. One that does not exist has no values.
func record(ctx context.Context, path string, keys ...string) map[string]string {
	out, _ := output(ctx, "/usr/bin/dscl", append([]string{".", "-read", path}, keys...)...)
	values := map[string]string{}
	for line := range strings.Lines(out) {
		if key, value, ok := strings.Cut(strings.TrimPrefix(line, "dsAttrTypeNative:"), ": "); ok {
			values[key] = strings.TrimSpace(value)
		}
	}
	return values
}

// createAccount makes the hidden user, or completes what is left of an earlier attempt.
func (a accountLauncher) createAccount(ctx context.Context, number int, home string) error {
	id, user, group := strconv.Itoa(firstUserID+number), "/Users/"+accountName(number), "/Groups/"+accountName(number)
	fixed := [][2]string{
		// macOS names the user's folder in /var/folders after this id, so a number keeps one folder
		// there. Only a new user can get an id of our choice, so it comes first.
		{"GeneratedUID", fmt.Sprintf("53414D00-0000-4000-8000-%012X", number)},
		{"UniqueID", id}, {"NFSHomeDirectory", home},
	}
	has := record(ctx, user, "GeneratedUID", "UniqueID", "NFSHomeDirectory")
	for _, value := range fixed {
		if was := has[value[0]]; was != "" && was != value[1] { // SAM was installed elsewhere before
			if err := dscl(ctx, "-delete", user); err != nil {
				return err
			}
			has = nil
			break
		}
	}
	for _, value := range fixed {
		// Not even the same value may be written again.
		if has[value[0]] == "" {
			if err := dscl(ctx, "-create", user, value[0], value[1]); err != nil {
				return err
			}
		}
	}
	for _, record := range [][]string{
		{group}, {group, "PrimaryGroupID", id}, {group, "Password", "*"},
		{user, "PrimaryGroupID", id}, {user, "IsHidden", "1"},
		// Nobody signs in as this user, whatever the workspace writes into its home.
		{user, "Password", "*"}, {user, "UserShell", "/usr/bin/false"},
	} {
		if err := dscl(ctx, append([]string{"-create"}, record...)...); err != nil {
			return err
		}
	}
	return nil
}

func (accountLauncher) deleteAccount(ctx context.Context, number int) error {
	var failed error
	for _, kind := range []string{"/Users", "/Groups"} {
		names, err := output(ctx, "/usr/bin/dscl", ".", "-list", kind)
		if err != nil {
			failed = errors.Join(failed, err)
		} else if slices.Contains(strings.Fields(names), accountName(number)) {
			failed = errors.Join(failed, dscl(ctx, "-delete", kind+"/"+accountName(number)))
		}
	}
	return failed
}

// as is a command that runs as a chat's user. It is not bound to a context: a slot must outlive the
// call that started it, and the supervisor.
func (accountLauncher) as(number int, name string, args ...string) *exec.Cmd {
	cmd := exec.Command(name, args...)
	id := uint32(firstUserID + number)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true, Credential: &syscall.Credential{Uid: id, Gid: id}}
	return cmd
}

func (a accountLauncher) Start(ctx context.Context, spec launchSpec) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, containerStartTimeout)
	defer cancel()
	at, err := a.Prepare(a.layout.SlotDir(spec.WorkspaceID))
	if err != nil {
		return "", err
	}
	number := at.UserID - firstUserID
	if err := a.kill(ctx, number); err != nil {
		return "", err
	}
	if err := a.createAccount(ctx, number, filepath.Join(at.Dir, "home")); err != nil {
		return "", err
	}
	cmd := a.as(number, spec.Binary)
	env, err := os.ReadFile(spec.EnvFile)
	if err != nil {
		return "", err
	}
	cmd.Env, cmd.Dir = strings.Split(strings.TrimSpace(string(env)), "\n"), at.Dir
	a.shareTools(ctx, number)
	log, err := os.OpenFile(a.layout.SlotLog(spec.WorkspaceID), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return "", err
	}
	defer log.Close()
	cmd.Stdout, cmd.Stderr = log, log
	if err := cmd.Start(); err != nil {
		return "", err
	}
	go func() { _ = cmd.Wait() }()
	return accountName(number), nil
}

// socket is where a chat's agent listens. Ports are every user's, and another chat could take one.
func (a accountLauncher) socket(number int) string {
	return filepath.Join(a.layout.Chats(), strconv.Itoa(number), "run", "agent.sock")
}

var errStranger = errors.New("someone else listens for a workspace")

// Dial asks macOS who listens there, because the chat could put a link to someone else's socket in
// that place, which would then see a caller that is root.
func (a accountLauncher) Dial(ctx context.Context, address string) (net.Conn, error) {
	name, _, _ := strings.Cut(address, ":")
	number, err := strconv.Atoi(strings.TrimPrefix(name, accountPrefix))
	if err != nil {
		return nil, fmt.Errorf("unexpected workspace address %q", address)
	}
	conn, err := (&net.Dialer{}).DialContext(ctx, "unix", a.socket(number))
	if err != nil {
		return nil, err
	}
	listener, err := listenerUser(conn.(*net.UnixConn))
	if err == nil && listener != firstUserID+number {
		err = fmt.Errorf("%w: user %d in place of %s", errStranger, listener, name)
	}
	if err != nil {
		return nil, errors.Join(err, conn.Close())
	}
	return conn, nil
}

func (a accountLauncher) Address(ctx context.Context, workspaceID string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, containerQueryTimeout)
	defer cancel()
	number, err := a.number(a.layout.SlotDir(workspaceID))
	if errors.Is(err, os.ErrNotExist) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	trimLog(a.layout.SlotLog(workspaceID))
	conn, err := a.Dial(ctx, accountName(number))
	if errors.Is(err, os.ErrNotExist) || errors.Is(err, syscall.ECONNREFUSED) || errors.Is(err, errStranger) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	return accountName(number), conn.Close()
}

// trimLog starts a log again that became too long. Whoever writes to it appends, and goes on.
func trimLog(path string) {
	if info, err := os.Stat(path); err == nil && info.Size() > slotLogLimit {
		_ = os.Truncate(path, 0)
	}
}

// kill ends everything the user runs. macOS has no control groups, and an agent's children can leave
// its process group but not its user. launchd would start again what the user left with it.
func (accountLauncher) kill(ctx context.Context, number int) error {
	id := strconv.Itoa(firstUserID + number)
	_ = command(ctx, "/bin/launchctl", "bootout", "user/"+id)
	for range killAttempts {
		_ = command(ctx, "/usr/bin/pkill", "-KILL", "-U", id)
		_, err := output(ctx, "/usr/bin/pgrep", "-U", id)
		var ended *exec.ExitError
		if errors.As(err, &ended) && ended.ExitCode() == 1 {
			return nil // no process is left
		}
		if err != nil {
			return err
		}
		pause(ctx, killPause)
	}
	return fmt.Errorf("processes of %s are still running", accountName(number))
}

func (a accountLauncher) Stop(ctx context.Context, workspaceID string) error {
	ctx, cancel := context.WithTimeout(ctx, containerRemoveTimeout)
	defer cancel()
	number, err := a.number(a.layout.SlotDir(workspaceID))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	return a.kill(ctx, number)
}

func (a accountLauncher) Remove(ctx context.Context, workspaceID string) error {
	ctx, cancel := context.WithTimeout(ctx, containerRemoveTimeout)
	defer cancel()
	number, err := a.number(a.layout.SlotDir(workspaceID))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if err := a.clearAccount(ctx, number); err != nil {
		return err
	}
	// What a chat locked, even root cannot delete, and not all of it stays while the chat sleeps. find
	// complains about folders of the user's settings, which macOS lets no service open.
	dir := filepath.Dir(filepath.Dir(a.socket(number)))
	_ = command(ctx, "/usr/bin/find", "-P", "-x", dir, "-path", filepath.Join(dir, "work"), "-prune", "-o",
		"-uid", strconv.Itoa(firstUserID+number), "-flags", "+uchg,uappnd", "-exec", "/usr/bin/chflags", "-h", "nouchg,nouappnd", "{}", "+")
	return nil
}

// clearAccount ends the user and deletes what it left in the places that are open to every user. The
// next chat with this number must not find any of it.
func (a accountLauncher) clearAccount(ctx context.Context, number int) error {
	if err := a.kill(ctx, number); err != nil {
		return err
	}
	id := strconv.Itoa(firstUserID + number)
	// What is in a folder that someone else opened to everybody. find holds on to the folder it is in,
	// so nobody can send it elsewhere. It says so where macOS does not let it in, and others can disturb
	// it: neither may keep the chat here.
	nested := slices.Concat([]string{"-P", "-x"}, sharedFolders, []string{"-mindepth", "2", "-uid", id, "!", "-type", "d", "-delete"})
	_ = command(ctx, "/usr/bin/find", nested...)
	patterns := []string{"/private/var/folders/*/*"}
	for _, folder := range sharedFolders {
		patterns = append(patterns, folder+"/*", folder+"/.*")
	}
	for _, pattern := range patterns {
		found, err := filepath.Glob(pattern)
		if err != nil {
			return err
		}
		for _, path := range found {
			info, err := os.Lstat(path)
			if err != nil {
				continue
			}
			if stat, ok := info.Sys().(*syscall.Stat_t); !ok || int(stat.Uid) != firstUserID+number {
				continue
			}
			// In a user's folder there, macOS keeps its list of the user's apps in a data vault, which
			// nobody can read or delete, root and the user included.
			if err := removeLocked(ctx, path); err != nil && !(strings.HasPrefix(path, "/private/var/folders/") && errors.Is(err, os.ErrPermission)) {
				return err
			}
		}
	}
	return nil
}

// RemoveAll also deletes the users, which macOS allows only a person's own terminal.
func (a accountLauncher) RemoveAll(ctx context.Context) error {
	names, err := output(ctx, "/usr/bin/dscl", ".", "-list", "/Users")
	if err != nil {
		return err
	}
	for _, name := range strings.Fields(names) {
		match := accountPattern.FindStringSubmatch(name)
		if match == nil {
			continue
		}
		number, err := strconv.Atoi(match[1])
		if err != nil || number > installerNumber {
			continue
		}
		if err := a.clearAccount(ctx, number); err != nil {
			return err
		}
		if err := a.deleteAccount(ctx, number); err != nil {
			return fmt.Errorf("macOS did not let this program delete the users that SAM made. In System Settings, under Privacy & Security, Full Disk Access, allow the app you run this in, such as Terminal, and run it again: %w", err)
		}
	}
	return command(ctx, "/sbin/pfctl", "-a", filterAnchor, "-F", "all")
}

// removeLocked deletes also what a program locked, which stops even root. Apple's rm unlocks it.
func removeLocked(ctx context.Context, path string) error {
	if err := os.RemoveAll(path); err == nil {
		return nil
	}
	_ = command(ctx, "/bin/rm", "-rf", path)
	return os.RemoveAll(path)
}

// vacate empties the folder of a chat that ended. macOS keeps a few folders of a user, such as
// Pictures and some that it manages itself in the Library, from every background service. They stay
// for the next chat with this number, and go with the uninstall. A chat can only write there what the
// service can delete.
func vacate(ctx context.Context, folder string) error {
	failed := removeLocked(ctx, folder)
	if failed == nil {
		return nil
	}
	if err := onlyGuardedLeft(folder, failed); err != nil {
		return err
	}
	// The last chat owned these, and may have opened them to others or closed them to itself.
	for _, path := range []string{folder, filepath.Join(folder, "home"), filepath.Join(folder, "home", "Library")} {
		if !exists(path) {
			continue
		}
		if err := errors.Join(command(ctx, "/bin/chmod", "-N", path), os.Chmod(path, 0o700)); err != nil {
			return err
		}
	}
	return nil
}

// onlyGuardedLeft returns why deleting failed, unless all that is left are folders of the user's home
// and what is in its Library.
func onlyGuardedLeft(folder string, failed error) error {
	home := filepath.Join(folder, "home")
	return filepath.WalkDir(folder, func(path string, entry fs.DirEntry, err error) error {
		switch {
		case entry != nil && entry.IsDir() && path == filepath.Join(home, "Library"):
			return fs.SkipDir
		case err != nil:
			return err
		case entry.IsDir() && (path == folder || path == home || strings.HasPrefix(path, home+string(filepath.Separator))):
			return nil
		}
		return fmt.Errorf("%s is still there: %w", path, failed)
	})
}

var accountPattern = regexp.MustCompile(`^` + accountPrefix + `(\d+)$`)
