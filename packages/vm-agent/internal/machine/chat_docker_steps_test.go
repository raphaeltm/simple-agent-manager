package machine

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// chatWithIDs is a launcher with one chat that has the first block, on a machine whose programs only write
// down how they were called. answers are lines of a shell's "case" on the whole call.
func chatWithIDs(t *testing.T, answers string) (c containerLauncher, called func() string) {
	t.Helper()
	if runtime.GOOS != "linux" {
		t.Skip("only on Linux can a chat have ids of its own")
	}
	before := chatIDsAttribute
	t.Cleanup(func() { chatIDsAttribute = before })
	chatIDsAttribute = "user.sam.chat-ids" // the real one is for root only
	testAccounts(t, reservedLine(firstChatID), reservedLine(firstChatID), chatUser(firstChatID)+":x:"+strconv.Itoa(firstChatID)+":1::/:/bin/false\n")
	log := filepath.Join(t.TempDir(), "log")
	script := `call="${0##*/} $*"; echo "$call" >> ` + log + `
case "$call" in
` + answers + `
"docker info"*) echo '["name=seccomp,profile=builtin"]';;
"docker inspect"*Pid*) echo 4242;;
"docker inspect"*SandboxKey*) echo /run/docker/netns/abc;;
"docker port"*) echo 127.0.0.1:4000;;
"systemctl show"*) echo loaded;;
"userdel"*) : > ` + accountIDs[0] + `;;
esac`
	programs := map[string]string{}
	for _, name := range []string{"docker", "systemctl", "systemd-run", "journalctl", "nsenter", "groupadd", "useradd", "userdel", "groupdel"} {
		programs[name] = script
	}
	fakePrograms(t, programs)
	c = containerLauncher{layout: Layout{Root: t.TempDir()}}
	dir := c.layout.SlotDir("W1")
	if err := errors.Join(os.MkdirAll(dir, 0o700), os.MkdirAll(c.layout.ChatEngine(false), 0o700), os.MkdirAll(c.layout.ChatDocker("W1"), 0o700)); err != nil {
		t.Fatal(err)
	}
	if err := unix.Lsetxattr(dir, chatIDsAttribute, []byte(strconv.Itoa(firstChatID)), 0); err != nil {
		t.Skipf("this file system keeps no attributes: %v", err)
	}
	return c, func() string {
		raw, _ := os.ReadFile(log)
		if err := os.Remove(log); err != nil && !errors.Is(err, os.ErrNotExist) {
			t.Fatal(err)
		}
		return string(raw)
	}
}

func TestAChatWithItsOwnDockerStartsOnlyWithIt(t *testing.T) {
	c, called := chatWithIDs(t, `"systemd-run"*) echo "no room" >&2; exit 1;;`)
	spec := launchSpec{WorkspaceID: "W1", Binary: c.layout.Binary(), Dir: c.layout.SlotDir("W1"), EnvFile: "/e"}
	before := lchown
	t.Cleanup(func() { lchown = before })
	lchown = func(string, int, int) error { return nil } // only root may give files away
	if address, err := c.Start(t.Context(), spec); err == nil || address != "" || !strings.Contains(err.Error(), "no room") {
		t.Errorf("a chat without its Docker started: %q %v", address, err)
	}
	calls := called()
	_, after, tried := strings.Cut(calls, "systemd-run ")
	if !tried || strings.Contains(calls, innerDockerImage) {
		t.Errorf("it did not try the chat's own Docker, or took the other kind:\n%s", calls)
	}
	// The agent that already ran must not count as a chat that started.
	if !strings.Contains(after, "docker rm --force --volumes sam-ws-w1\n") || !strings.Contains(after, "systemctl stop sam-chat-w1.service") {
		t.Errorf("the failed start left something:\n%s", after)
	}

	c, called = chatWithIDs(t, "")
	spec.Dir, spec.Binary = c.layout.SlotDir("W1"), c.layout.Binary()
	if address, err := c.Start(t.Context(), spec); err != nil || address != "127.0.0.1:4000" {
		t.Errorf("got %q %v", address, err)
	}
	if calls := called(); !strings.Contains(calls, "--unit=sam-chat-w1.service") {
		t.Errorf("it started without its own Docker:\n%s", calls)
	}

	// Nothing of the clouds is in reach before the agent goes on, and an older release cannot start the chat.
	c, called = chatWithIDs(t, `"docker network inspect"*) exit 1;;`)
	spec.Dir, spec.Binary = c.layout.SlotDir("W1"), c.layout.Binary()
	if _, err := c.Start(t.Context(), spec); err != nil {
		t.Fatal(err)
	}
	calls = called()
	rest := calls
	for _, step := range []string{"docker network create --label sam.machine --config-only sam-ws-w1\n", "docker network create --label sam.machine --ipv6=false sam-ws-w1-own\n",
		"--network sam-ws-w1-own ", "ip route add unreachable 100.100.100.200\n", "ip route add unreachable 192.0.0.192\n",
		"ip rule add to 168.63.129.16 ipproto tcp unreachable\n", "ip route add unreachable 169.254.0.0/16\n", "systemd-run "} {
		_, after, found := strings.Cut(rest, step)
		if !found {
			t.Fatalf("no %q at its place in:\n%s", step, calls)
		}
		rest = after
	}

	testAccounts(t, "", "", "")
	if _, err := c.Start(t.Context(), spec); err == nil || strings.Contains(called(), "docker run") {
		t.Errorf("a chat started with ids that are not reserved any more: %v", err)
	}
}

func TestAChatThatLostItsDockerCountsAsNotRunning(t *testing.T) {
	for state, want := range map[string]string{"loaded": "127.0.0.1:4000", "not-found": ""} {
		c, _ := chatWithIDs(t, `"systemctl show"*) echo `+state+`;;`)
		if address, err := c.Address(t.Context(), "W1"); err != nil || address != want {
			t.Errorf("with the service %s: %q %v, want %q", state, address, err, want)
		}
		// A chat without a Docker of its own has no such service.
		if err := os.Mkdir(c.layout.SlotDir("OLD"), 0o700); err != nil {
			t.Fatal(err)
		}
		if address, err := c.Address(t.Context(), "OLD"); err != nil || address != "127.0.0.1:4000" {
			t.Errorf("a chat of the other kind: %q %v", address, err)
		}
	}
}

func TestStopAndRemoveEndAChatsOwnDocker(t *testing.T) {
	c, called := chatWithIDs(t, "")
	if err := c.Stop(t.Context(), "W1"); err != nil {
		t.Fatal(err)
	}
	if calls := called(); !strings.Contains(calls, "systemctl stop sam-chat-w1.service") {
		t.Errorf("a stopped chat keeps its Docker:\n%s", calls)
	}
	if with, err := c.layout.releaseUnusedChatIDs(t.Context()); err != nil || with != 1 || strings.Contains(called(), "userdel") {
		t.Errorf("the ids were given up while a chat has them: %d %v", with, err)
	}
	if err := c.Remove(t.Context(), "W1"); err != nil {
		t.Fatal(err)
	}
	if calls := called(); !strings.Contains(calls, "systemctl stop sam-chat-w1.service") || !strings.Contains(calls, "userdel "+chatUser(firstChatID)) {
		t.Errorf("a removed chat leaves something:\n%s", calls)
	}
	if exists(c.layout.ChatDocker("W1")) {
		t.Error("its images are still there")
	}

	_, called = chatWithIDs(t, "")
	testAccounts(t, "", "", chatUser(firstChatID)+":x:"+strconv.Itoa(firstChatID)+":1::/:/bin/false\n")
	if err := removeChatDockers(t.Context()); err != nil {
		t.Fatal(err)
	}
	if calls := called(); !strings.Contains(calls, "systemctl stop sam-chat-*.service") || !strings.Contains(calls, "userdel "+chatUser(firstChatID)) {
		t.Errorf("uninstalling without the reservation left something:\n%s", calls)
	}
}

// A release from before chats could have their own Docker deletes only the folder of such a chat.
func TestLostChatDockersAreRemoved(t *testing.T) {
	c, called := chatWithIDs(t, "")
	lost := c.layout.ChatDocker("LOST")
	if err := os.MkdirAll(lost, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := c.layout.removeLostChatDockers(t.Context()); err != nil {
		t.Fatal(err)
	}
	calls := called()
	if exists(lost) || !strings.Contains(calls, "systemctl stop sam-chat-lost.service") {
		t.Errorf("a chat that is gone has left something:\n%s", calls)
	}
	if !exists(c.layout.ChatDocker("W1")) || strings.Contains(calls, "sam-chat-w1") || strings.Contains(calls, "userdel") {
		t.Errorf("a chat that is there lost something:\n%s", calls)
	}
	if err := os.RemoveAll(c.layout.SlotDir("W1")); err != nil {
		t.Fatal(err)
	}
	if err := c.layout.removeLostChatDockers(t.Context()); err != nil {
		t.Fatal(err)
	}
	if calls := called(); exists(c.layout.ChatDocker("W1")) || !strings.Contains(calls, "userdel "+chatUser(firstChatID)) {
		t.Errorf("the account of a chat that is gone is still there:\n%s", calls)
	}
}

func TestWriteChatAccounts(t *testing.T) {
	layout := Layout{Root: t.TempDir()}
	if err := layout.writeChatAccounts("W1", firstChatID); err != nil {
		t.Fatal(err)
	}
	for name, want := range map[string]string{
		"subids":       "chat:268435457:65535\n",
		"passwd":       "root:x:0:0:root:/root:/bin/sh\nchat:x:268435456:268435456::/engine:/bin/sh\n",
		"agent-passwd": "root:x:0:0:root:/root:/bin/bash\n" + slotUserName + ":x:268436456:268436456::/workspaces/home:/bin/bash\nnobody:x:65534:65534::/nonexistent:/usr/sbin/nologin\n",
		"agent-group":  "root:x:0:\n" + slotUserName + ":x:268436456:\nnogroup:x:65534:\n",
	} {
		if got, err := os.ReadFile(filepath.Join(layout.ChatDocker("W1"), name)); err != nil || string(got) != want {
			t.Errorf("%s: %q %v, want %q", name, got, err, want)
		}
	}
}

func TestSwitchingChatDocker(t *testing.T) {
	c, called := chatWithIDs(t, "")
	layout := c.layout
	if err := os.RemoveAll(layout.SlotDir("W1")); err != nil {
		t.Fatal(err)
	}
	works := func(context.Context) error { return nil }
	fails := func(context.Context) error { return errors.New("it does not") }
	reserve := func() {
		if err := os.MkdirAll(layout.ChatEngine(false), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	released := func() bool { return !exists(layout.chatEngines()) }
	if err := switchChatDockerOn(t.Context(), layout, fails, works); err == nil || exists(layout.chatDockerSetting()) || !strings.Contains(called(), "userdel") {
		t.Errorf("a failed trial: %v, on: %t", err, exists(layout.chatDockerSetting()))
	}
	for _, second := range []error{nil, errors.New("nor now")} {
		reserve()
		var readOn []bool // what the service finds each time it starts
		err := switchChatDockerOn(t.Context(), layout, works, func(context.Context) error {
			readOn = append(readOn, exists(layout.chatDockerSetting()))
			if released() {
				t.Error("the ids were gone while the service could still give them out")
			}
			if len(readOn) == 1 {
				return errors.New("it does not start")
			}
			return second
		})
		if err == nil || exists(layout.chatDockerSetting()) || released() != (second == nil) || !slices.Equal(readOn, []bool{true, false}) {
			t.Errorf("a service that does not start again, then %v: %v, on: %t, released: %t, read: %v", second, err, exists(layout.chatDockerSetting()), released(), readOn)
		}
	}
	reserve()
	// The setting cannot be written, but what is in its place can be removed.
	if err := switchChatDockerOn(t.Context(), layout, func(context.Context) error { return os.Mkdir(layout.chatDockerSetting(), 0o700) }, works); err == nil ||
		exists(layout.chatDockerSetting()) || !released() {
		t.Errorf("a setting that cannot be written: %v, on: %t, released: %t", err, exists(layout.chatDockerSetting()), released())
	}
	reserve()
	inTheWay := func(context.Context) error { return os.MkdirAll(filepath.Join(layout.chatDockerSetting(), "x"), 0o700) }
	if err := switchChatDockerOn(t.Context(), layout, inTheWay, works); err == nil || released() {
		t.Errorf("a setting that can be neither written nor removed: %v, released: %t", err, released())
	}
	if err := os.RemoveAll(layout.chatDockerSetting()); err != nil {
		t.Fatal(err)
	}
	// Another "off" would release the ids that this "on" just reserved.
	if err := switchChatDockerOn(t.Context(), layout, func(ctx context.Context) error {
		if err := switchChatDockerOff(ctx, layout, works); err == nil {
			t.Error("switched off in the middle of switching on")
		}
		return errors.New("enough")
	}, works); err == nil {
		t.Error("a failed trial is no failure")
	}
	if err := switchChatDockerOn(t.Context(), layout, works, works); err != nil || !exists(layout.chatDockerSetting()) {
		t.Errorf("switching on: %v", err)
	}
	// Again, it repairs. If it cannot, it stays on: chats may have a Docker of their own.
	repaired := false
	if err := switchChatDockerOn(t.Context(), layout, func(context.Context) error { repaired = true; return nil }, works); err != nil || !repaired {
		t.Errorf("switching on again: %v, repaired: %t", err, repaired)
	}
	reserve()
	if err := switchChatDockerOn(t.Context(), layout, fails, works); err == nil || !exists(layout.chatDockerSetting()) || released() {
		t.Errorf("a repair that fails: %v, on: %t, released: %t", err, exists(layout.chatDockerSetting()), released())
	}
	// What a trial left that was cut off is no chat that would keep the ids.
	if err := os.MkdirAll(layout.SlotDir(chatDockerTrial), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := switchChatDockerOff(t.Context(), layout, works); err != nil || exists(layout.chatDockerSetting()) || exists(layout.SlotDir(chatDockerTrial)) || exists(layout.chatEngines()) {
		t.Errorf("switching off: %v", err)
	}
}

// A chat whose files move while "off" counts would be missed, and lose its reservation.
func TestChatsDoNotMoveWhileTheirIDsAreCounted(t *testing.T) {
	c, called := chatWithIDs(t, "")
	done, err := c.layout.waitFor(chatIDsLock)
	if err != nil {
		t.Fatal(err)
	}
	defer done()
	moved, released := make(chan error, 1), make(chan error, 1)
	go func() { moved <- c.layout.moveSlotDir("W1", "W2") }()
	go func() {
		with, err := c.layout.releaseUnusedChatIDs(t.Context())
		if err == nil && with != 1 {
			err = fmt.Errorf("%d chats counted", with)
		}
		released <- err
	}()
	select {
	case err := <-moved:
		t.Fatalf("a chat moved meanwhile: %v", err)
	case err := <-released:
		t.Fatalf("the ids were counted meanwhile: %v", err)
	case <-time.After(100 * time.Millisecond):
	}
	done()
	if err := errors.Join(<-moved, <-released); err != nil || !exists(c.layout.SlotDir("W2")) || strings.Contains(called(), "userdel") {
		t.Errorf("after that: %v", err)
	}
}

// A release from before chats could have their own Docker never takes over while there are some.
func TestOnlyReleasesThatKnowChatDockerTakeOver(t *testing.T) {
	testAccounts(t, reservedLine(firstChatID), reservedLine(firstChatID), "")
	r := newRig(t, &stubLauncher{})
	put := func(path, content string) {
		if err := os.WriteFile(path, []byte(content), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	program := func(version, knows string) string {
		return "#!/bin/sh\ncase $2 in version) echo " + version + ";; chat-docker-check) " + knows + ";; *) exit 1;; esac\n"
	}
	put(r.layout.Binary(), "old")
	offer := func(version, knows string) (bool, error) {
		r.sam.files = map[string]string{"/api/agent/download": program(version, knows)}
		return update(t.Context(), r.layout, r.slots.cp, wanted{AgentRelease: version})
	}
	for version, knows := range map[string]string{"before": "exit 1", "odd": "echo 0"} {
		if updated, err := offer(version, knows); updated || err == nil || !strings.Contains(err.Error(), "a Docker of their own") || !r.layout.failedLately(version) {
			t.Errorf("%s: updated=%v err=%v", version, updated, err)
		}
	}
	if raw, _ := os.ReadFile(r.layout.Binary()); string(raw) != "old" {
		t.Errorf("the agent is %q now", raw)
	}
	if updated, err := offer("next", "echo 1"); !updated || err != nil {
		t.Errorf("a newer release: updated=%v err=%v", updated, err)
	}
	// The release from before an update can come back for a while.
	put(r.layout.previousBinary(), program("before", "exit 1"))
	if err := r.layout.undoUpdate("a test"); err == nil || errors.Is(err, errUpdated) {
		t.Errorf("a release from before this came back: %v", err)
	}
	if err := r.layout.staysWithChatDocker(t.Context()); err == nil {
		t.Error("switched on while the release before may come back")
	}
	put(r.layout.previousBinary(), program("last", "echo 1"))
	if err := errors.Join(r.layout.staysWithChatDocker(t.Context()), os.MkdirAll(filepath.Dir(r.layout.trialFile()), 0o700)); err != nil {
		t.Error(err)
	}
	back := make(chan error, 1)
	if err := r.layout.changeLock(func() error { // as while the owner switches this on
		go func() { back <- r.layout.undoUpdate("a test") }()
		select {
		case err := <-back:
			return fmt.Errorf("a version came back meanwhile: %w", err)
		case <-time.After(300 * time.Millisecond):
			return nil
		}
	}); err != nil {
		t.Fatal(err)
	}
	if err := <-back; !errors.Is(err, errUpdated) {
		t.Errorf("a release that knows these chats does not come back: %v", err)
	}
	testAccounts(t, "", "", "")
	if updated, err := offer("other", "exit 1"); !updated || err != nil {
		t.Errorf("a machine that never had such chats cannot change its release: updated=%v err=%v", updated, err)
	}
}

// Accounts that came to the machine later could have the same ids.
func TestAChatDoesNotStartOnceAccountsComeFromElsewhere(t *testing.T) {
	testAccounts(t, reservedLine(firstChatID), reservedLine(firstChatID), "")
	if err := checkChatIDs(firstChatID); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(nameServices, []byte("passwd: files ldap\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := checkChatIDs(firstChatID); err == nil {
		t.Error("a chat with ids of its own may start")
	}
	if err := checkChatIDs(0); err != nil {
		t.Errorf("another chat may not: %v", err)
	}
}

func TestListenForChats(t *testing.T) {
	layout := Layout{Root: filepath.Join("/tmp", "sam-listen-"+strconv.Itoa(os.Getpid()))} // a socket's path must be short
	t.Cleanup(func() { _ = os.RemoveAll(layout.Root) })
	l := containerLauncher{layout: layout}
	testAccounts(t, "", "", "")
	if listener, err := listenForChats(l, layout); err != nil || listener != nil || exists(layout.chatRun()) {
		t.Errorf("a machine without the setting has another socket: %v %v", listener, err)
	}
	testAccounts(t, reservedLine(firstChatID), reservedLine(firstChatID), "")
	listener, err := listenForChats(l, layout)
	if err != nil || listener == nil {
		t.Fatalf("no socket for the chats: %v", err)
	}
	defer listener.Close()
	entries, err := os.ReadDir(layout.chatRun())
	if err != nil || len(entries) != 1 || !slices.ContainsFunc(entries, func(e os.DirEntry) bool { return e.Name() == filepath.Base(layout.BrokerSocket()) }) {
		t.Errorf("chats see %v %v", entries, err)
	}
}
