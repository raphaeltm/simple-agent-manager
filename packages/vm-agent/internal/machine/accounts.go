package machine

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"os"
	"os/user"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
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
	// killTimeout bounds kill: a user whose processes outlast it is not cleared, and its number is not
	// given to another chat.
	killTimeout = 20 * time.Second
	// bootoutTimeout bounds each of launchd's two stops of the user's jobs.
	bootoutTimeout = 5 * time.Second
	killPause      = 100 * time.Millisecond
	// emptyLooks is how many lists in a row must hold none of the user's processes.
	emptyLooks = 3
	// killAllTimeout bounds the user's own kill -1.
	killAllTimeout = 2 * time.Second
	shareTimeout   = 10 * time.Second
	// The packet filter's rules below com.apple are read by the rules every Mac has.
	filterAnchor = "com.apple/org.simple-agent-manager"
)

// sharedFolders are the places on every Mac where a chat can put files, in /private/var/db in a few
// folders below. More look open to everybody, such as /Library/AppStore, but macOS keeps out what a
// service starts.
var sharedFolders = []string{"/private/tmp", "/private/var/tmp", "/Users/Shared", "/Library/Caches", "/private/var/db"}

// ownersSharedFolders are those of them that hold no files of the system, where an owner may remove
// their own files.
var ownersSharedFolders = []string{"/private/tmp", "/private/var/tmp", "/Users/Shared"}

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

// openHomes are the home folders that every user of this Mac can look into, chats included. macOS closes
// new ones, but those of older accounts are often open.
func openHomes(users string) []string {
	entries, _ := os.ReadDir(users)
	var open []string
	for _, entry := range entries {
		info, err := entry.Info()
		if err == nil && entry.IsDir() && entry.Name() != "Shared" && info.Mode().Perm()&0o005 != 0 {
			open = append(open, filepath.Join(users, entry.Name()))
		}
	}
	return open
}

func (l Layout) Chats() string { return filepath.Join(l.Root, "chats") }

func newAccountLauncher(ctx context.Context, layout Layout) (launcher, error) {
	if err := command(ctx, "/usr/bin/xcode-select", "--print-path"); err != nil {
		return nil, errors.New("SAM needs Apple's developer tools on this Mac: install Xcode, or run `xcode-select --install`, and try again")
	}
	if _, err := os.Stat(layout.Root); err != nil {
		return accountLauncher{layout}, nil // nothing is installed yet: this only was the check
	}
	l := accountLauncher{layout}
	if err := l.closeChats(ctx); err != nil {
		return nil, err
	}
	// The metadata network, and the SAM tools ports of each chat (accounts_sam_tools.go).
	return l, loadFilter(ctx, layout)
}

// portsOf are the ports of the chat's agent.
func portsOf(number int) slotPorts {
	port := firstPort + 2*number
	return slotPorts{Agent: port, Broker: port + 1}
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

// Prepare is where a chat's agent runs and what it is told, with the chat's process limit, once for
// each start of the agent (slotManager.start).
func (a accountLauncher) Prepare(ctx context.Context, slotDir string) (place, error) {
	at, err := a.placeFor(ctx, slotDir)
	if err == nil {
		at.Env = append(at.Env, a.processLimitEntry(filepath.Base(slotDir), at.UserID-firstUserID))
	}
	return at, err
}

func (a accountLauncher) placeFor(ctx context.Context, slotDir string) (place, error) {
	number, err := a.number(slotDir)
	switch {
	case errors.Is(err, os.ErrNotExist):
		number, err = a.claimCleared(ctx, slotDir)
	case err == nil && exists(a.layout.checking(number)):
		// The service stopped while it checked the number for this chat, which never started. When the
		// check gave the number up, the chat tries others; a number it could not retire stays linked.
		if err = a.checkClaimed(ctx, slotDir, number); err != nil && !exists(slotDir) {
			number, err = a.claimCleared(ctx, slotDir)
		}
	case err == nil:
		// The chat runs again on its number, such as after it woke: what a later try finds is its new
		// work, so the tries before do not count towards retiring the number.
		a.layout.ranAgain(number)
	}
	if err != nil {
		return place{}, err
	}
	name := accountName(number)
	dir := filepath.Join(a.layout.Chats(), strconv.Itoa(number))
	at := place{Dir: dir, UserID: firstUserID + number,
		Ports: portsOf(number),
		Path:  []string{"/opt/homebrew/bin"},
		// Tools such as XcodeGen refuse to run without a user name, and CocoaPods without a UTF-8
		// locale.
		Env: []string{"USER=" + name, "LOGNAME=" + name, "LANG=en_US.UTF-8", "TMPDIR=" + filepath.Join(dir, "run"),
			"VM_AGENT_TUNNEL_SOCKET=" + a.socket(number),
			// The agent's own listener, for the chat's git helper, instead of a port another chat could take.
			"VM_AGENT_SOCKET=" + filepath.Join(filepath.Dir(a.socket(number)), "local.sock"),
			// The Mac's own Git settings ask the keychain for a password before they ask SAM.
			"GIT_CONFIG_NOSYSTEM=1", "XCODE_XCCONFIG_FILE=" + xcodeSettingsFile(dir)},
	}
	if docker := (macDocker{a.layout}); docker.on() {
		at.Path = append([]string{docker.client()}, at.Path...) // before a client of the owner's
		at.Env = append(at.Env, docker.environment(filepath.Base(slotDir))...)
	}
	return at, nil
}

// numbering keeps the links in place while someone looks for a free number.
var numbering sync.Mutex

// claim gives a new chat the lowest number that is free. A chat has its number for as long as there is a
// link to its folder, and the link goes last (deleteSlotDir). So a stop halfway keeps no number.
// A number that waits for its next try, that a walk for the files of released numbers may still
// delete files of (covers), or that this start tried already (tried), is not free.
// withNoted: of the numbers below the lowest free one with no note whose waiting note is due, the one
// whose last try is the oldest is given (dueLongestUntried), so numbers kept back take turns and one
// held for good never hides a clear one behind it; hadNote says whether the number given has one.
func (a accountLauncher) claim(slotDir string, tried map[int]bool, withNoted bool) (number int, hadNote bool, err error) {
	numbering.Lock()
	defer numbering.Unlock()
	taken, err := a.taken()
	if err != nil {
		return 0, false, err
	}
	now := time.Now()
	refused := func(number int) bool {
		return tried[number] || macDocker{a.layout}.mayHold(number) || a.layout.isRetired(number) || files.covers(number) || foreign(number)
	}
	// The lowest free number with no note; with withNoted, a due noted number below it may go instead.
	number = freeNumber(taken, func(number int) bool {
		return refused(number) || a.layout.noted(number)
	})
	if withNoted {
		below := func(n int) bool {
			return refused(n) || (number >= 0 && n >= number) || !samToolsBlockFree(n)
		}
		if pick := a.layout.dueLongestUntried(taken, below, now); pick >= 0 {
			number = pick
		} else if number < 0 {
			// Every number is noted or refused, and each due one has ports held: one of those goes,
			// as freeNumber gives out a held block last, so no program can refuse every new chat.
			number = a.layout.dueLongestUntried(taken, refused, now)
		}
	}
	if number < 0 {
		return 0, false, a.noRoom(len(taken))
	}
	hadNote = a.layout.noted(number)
	folder := filepath.Join(a.layout.Chats(), strconv.Itoa(number))
	// The note goes first: a chat whose link is there and the note too is checked before it starts.
	if err := writeNote(a.layout.checking(number), accountNote{Since: time.Now(), Reason: "checked before a new workspace has it"}); err != nil {
		return 0, false, err
	}
	if err := errors.Join(os.MkdirAll(folder, 0o700), os.Symlink(folder, slotDir)); err != nil {
		return 0, false, err
	}
	// The block's rules, before its account runs anything. If they cannot be loaded, the
	// workspace still starts, without SAM tools, and the reason is recorded (GuardSamTools).
	reloadSamToolsRulesLocked(context.Background(), a.layout)
	return number, hadNote, nil
}

// taken are the numbers that chats have. The caller holds numbering.
func (a accountLauncher) taken() (map[int]bool, error) {
	entries, err := os.ReadDir(a.layout.Slots())
	if err != nil {
		return nil, err
	}
	taken := map[int]bool{}
	for _, entry := range entries {
		number, err := a.number(a.layout.SlotDir(entry.Name()))
		if errors.Is(err, os.ErrNotExist) {
			continue // deleted since
		}
		if err != nil {
			return nil, err
		}
		taken[number] = true
	}
	return taken, nil
}

// moveSlotDir gives the files of one slot to another.
func (l Layout) moveSlotDir(from, to string) error {
	numbering.Lock()
	defer numbering.Unlock()
	done, err := l.waitFor(chatIDsLock)
	if err != nil {
		return err
	}
	defer done()
	return os.Rename(l.SlotDir(from), l.SlotDir(to))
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
		err = runFor(ctx, write, shareTimeout)
	}
	if err != nil {
		slog.Warn("machine: this workspace has to look for Apple's tools itself", "error", err)
	}
}

// Warm runs the agents' own install scripts as a user that owns nothing else, and then takes what
// they wrote away from it, so that no workspace can change them.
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
	return errors.Join(err, a.clearAccount(ending, installerNumber), give(ending, "root:wheel", a.layout.Agents()))
}

// give hands folders over with all that is in them, but no file that has a second name. macOS lets
// everyone make another name for a file of root, and an install script that did would be given it.
func give(ctx context.Context, owner string, folders ...string) error {
	args := slices.Concat([]string{"-P"}, folders, []string{"(", "-type", "d", "-o", "-links", "1", ")", "-exec", "/usr/sbin/chown", "-h", owner, "{}", "+"})
	return command(ctx, "/usr/bin/find", args...)
}

func tail(text string, limit int) string { return text[max(0, len(text)-limit):] }

func (a accountLauncher) Start(ctx context.Context, spec launchSpec) (string, error) {
	// The chat's own account must not be able to debug its agent (hardened.go).
	if err := ensureHardened(ctx, a.layout, spec.Binary); err != nil {
		return "", err
	}
	ctx, cancel := context.WithTimeout(ctx, containerStartTimeout)
	defer cancel()
	at, err := a.placeFor(ctx, a.layout.SlotDir(spec.WorkspaceID)) // what the agent is told is in spec.EnvFile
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
	if err := a.access().admit(ctx, number); err != nil {
		return "", err
	}
	if err := a.giveBuilds(ctx, spec.WorkspaceID, at.Dir, number); err != nil {
		return "", err
	}
	settings, err := os.ReadFile(spec.EnvFile)
	if err != nil {
		return "", err
	}
	a.shareTools(ctx, number)
	docker := macDocker{a.layout}
	withDocker := docker.on()
	if withDocker {
		docker.finish(ctx, number)
		go a.finishEarlier(context.WithoutCancel(ctx))
		if err := a.openToDocker(ctx, at, number); err != nil {
			slog.Warn("machine: containers cannot use this workspace's files", "workspaceId", spec.WorkspaceID, "error", err)
		}
	}
	log, err := os.OpenFile(a.layout.SlotLog(spec.WorkspaceID), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return "", err
	}
	defer log.Close()
	// Checked again just before it runs: an undone update can have replaced the file meanwhile.
	if err := checkHardenedFile(spec.Binary); err != nil {
		return "", err
	}
	cmd, secret, err := a.agentCommand(number, at.Dir, spec.Binary, settings)
	if err != nil {
		return "", err
	}
	if withDocker {
		docker.admit(cmd)
	}
	cmd.Stdout, cmd.Stderr = log, log
	if err := startHandedOver(cmd, secret); err != nil {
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

// kill ends everything the user runs: every process with its user ID as its real, effective or
// saved one (processesOf). macOS has no control groups, and an agent's children can leave its process
// group but not its user. launchd would start again what the user left with it, so its jobs go first
// and once more after the processes, when nothing of the user is left to register a new one. Each
// round ends when emptyLooks lists in a row, a pause apart, hold none of the user's processes: a
// process that forks and ends at once can be missing from one list, and fewer looks make that likelier.
// It takes at most killTimeout plus bootoutTimeout for each of launchd's two stops, so the sweeps
// keep killTimeout however long launchd takes.
func (a accountLauncher) kill(ctx context.Context, number int) error {
	id := firstUserID + number
	deadline, cancel := context.WithTimeout(ctx, killTimeout+2*bootoutTimeout)
	defer cancel()
	for range 2 {
		// launchd may wait for a job that ignores the signal to stop, so this has a bound of its own.
		stop, stopped := context.WithTimeout(deadline, bootoutTimeout)
		if err := bootOut(stop, id); err != nil && errors.Is(stop.Err(), context.DeadlineExceeded) {
			// The processes below are still ended and counted; this says why a job may come back.
			slog.Warn("machine: launchd did not stop the user's jobs in time", "user", accountName(number), "timeout", bootoutTimeout)
		}
		stopped()
		if err := a.endProcesses(deadline, number); err != nil {
			return err
		}
	}
	return nil
}

func (a accountLauncher) endProcesses(ctx context.Context, number int) error {
	id := firstUserID + number
	for empty := 0; empty < emptyLooks; {
		if err := ctx.Err(); err != nil {
			return fmt.Errorf("processes of %s may still run: %w", accountName(number), err)
		}
		// A signal sent as the user reaches every process it may signal in one call. The user's own
		// processes can stop this helper; the list below is what decides.
		endAllAs(ctx, a, number)
		found, err := userProcesses(id)
		if err != nil {
			return fmt.Errorf("could not list the processes of %s: %w", accountName(number), err)
		}
		if len(found) == 0 {
			empty++
		} else {
			empty = 0
			for _, p := range found {
				_ = endProcess(id, p) // one that ended since is gone already
			}
		}
		if empty < emptyLooks {
			pause(ctx, killPause)
		}
	}
	return nil
}

// bootOut takes the user's jobs from launchd, userProcesses lists the processes of a user, endProcess
// ends one, endAllAs signals as the user, and processUsers lists the user IDs of all processes; tests
// replace them.
var (
	bootOut = func(ctx context.Context, id int) error {
		return command(ctx, "/bin/launchctl", "bootout", "user/"+strconv.Itoa(id))
	}
	processUsers  = usersOfProcesses
	userProcesses = processesOf
	endProcess    = endProcessOf
	endAllAs      = func(ctx context.Context, a accountLauncher, number int) {
		cmd := a.as(number, "/bin/kill", "-KILL", "-1")
		cmd.Env, cmd.Dir = []string{}, "/" // nothing of the service for the user to read
		_ = runFor(ctx, cmd, killAllTimeout)
	}
)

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
	if err := a.kill(ctx, number); err != nil {
		return err
	}
	return a.access().dismiss(ctx, number)
}

func (a accountLauncher) Remove(ctx context.Context, workspaceID string) error {
	return a.remove(ctx, workspaceID, false)
}

func (a accountLauncher) remove(ctx context.Context, workspaceID string, keep bool) error {
	ctx, cancel := context.WithTimeout(ctx, containerRemoveTimeout)
	defer cancel()
	number, err := a.number(a.layout.SlotDir(workspaceID))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	// Until the user is clear the chat is not over, and its number goes to no other. SAM asks again
	// every few seconds; a number that is not clear is tried again only when its next try is due. The
	// wait is for the next check only: a chat that is stopped has its processes ended now, such as one
	// that woke while its number still waited.
	if note, waiting := a.layout.waiting(number, time.Now()); waiting {
		notClear := fmt.Errorf("%s is not clear yet (%s, %d tries), and is tried again at %s: %s", accountName(number), note.State, note.Attempts, note.nextTry().UTC().Format(time.RFC3339), note.Reason)
		return errors.Join(notClear, a.endWhatRuns(ctx, workspaceID, number))
	}
	released := a.release(ctx, workspaceID, number, keep)
	if keep && onlyHeldByLaunchd(released) {
		// A chat that sleeps keeps its number, so launchd's record keeps nothing back from anyone: no note,
		// and the release when the chat ends looks again.
		return a.layout.settle(number, nil, time.Now())
	}
	err = a.layout.settle(number, released, time.Now())
	if onlyHeldByLaunchd(err) {
		// Nothing else of the user is left: the chat goes, and its note keeps the number from the next
		// chat until a try finds launchd's record clear.
		slog.Warn("machine: launchd keeps a workspace account's number back, and the workspace goes", "user", accountName(number), "error", err)
		return nil
	}
	return err
}

// endWhatRuns ends the processes and containers of a chat whose number waits for its next check. A
// release ended them already unless the chat ran again since. The kill runs when the user has a
// process, and first, as in release, so that none starts a container after they went. Containers go
// when the chat ran again since the note (RanAgain), a process of it ran, Docker did not finish an
// earlier ask (its note for the number), or the note cannot be read: a woken chat's may run with no
// process of its user, and a try's release clears RanAgain whatever Docker did. RanAgain is cleared
// once the kill and Docker both finished, so Docker is asked once per run, not at every retry.
func (a accountLauncher) endWhatRuns(ctx context.Context, workspaceID string, number int) error {
	var err error
	running := false
	if found, listErr := userProcesses(firstUserID + number); listErr != nil || len(found) > 0 {
		running, err = true, a.kill(ctx, number)
	}
	note, ok := readNote(a.layout.clearing(number))
	d := macDocker{a.layout}
	if ok && !note.RanAgain && !running && !d.mayHold(number) {
		return err
	}
	// The chat ran again, something of it ran, Docker did not finish an earlier ask, or the note
	// cannot be read.
	d.endContainers(ctx, number, workspaceID)
	if !ok || !note.RanAgain || err != nil || d.mayHold(number) {
		return err // asked again at the next retry while a kill failed or Docker did not finish
	}
	note.RanAgain = false
	if writeErr := writeNote(a.layout.clearing(number), note); writeErr != nil {
		slog.Warn("machine: a workspace account's note is not updated after its containers were ended", "user", accountName(number), "error", writeErr)
	}
	return err
}

// RemoveKeepingFiles ends a chat that goes to sleep: its number stays its own, with its files, for
// the chat that wakes. The walk for files of the user waits until the number is given up.
func (a accountLauncher) RemoveKeepingFiles(ctx context.Context, workspaceID string) error {
	return a.remove(ctx, workspaceID, true)
}

func (a accountLauncher) release(ctx context.Context, workspaceID string, number int, keep bool) error {
	// The user and its jobs go first, so none runs while the rest is cleared.
	steps := janitor.clear(ctx, a, number)
	macDocker{a.layout}.endContainers(ctx, number, workspaceID)
	a.leaveBuilds(ctx, workspaceID, number)
	// A chat that sleeps keeps its number, so nobody else can reach what it left: its files stay, in
	// the shared places too (a clone in /tmp with names in the chat's own folder), until it is given up.
	// Then the walk deletes them, once the user's processes are certainly gone: one still running
	// could make files behind it.
	if !keep && steps == nil {
		steps = files.try(ctx, a, number)
	}
	// What a chat locked, even root cannot delete, and not all of it stays while the chat sleeps. find
	// complains about folders of the user's settings, which macOS lets no service open.
	dir := filepath.Dir(filepath.Dir(a.socket(number)))
	_ = command(ctx, "/usr/bin/find", "-P", "-x", dir, "-path", filepath.Join(dir, "work"), "-prune", "-o",
		"-uid", strconv.Itoa(firstUserID+number), "-flags", "+uchg,uappnd", "-exec", "/usr/bin/chflags", "-h", "nouchg,nouappnd", "{}", "+")
	return decide(ctx, a, number, errors.Join(steps, a.access().dismiss(ctx, number)), !keep)
}
