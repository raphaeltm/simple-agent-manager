package machine

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"

	"github.com/workspace/vm-agent/internal/chatengine"
)

// testAccounts gives a test files of its own in place of the machine's lists of accounts.
func testAccounts(t *testing.T, subuid, subgid, passwd string) {
	t.Helper()
	dir := t.TempDir()
	write := func(name, content string) string {
		path := filepath.Join(dir, name)
		if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
		return path
	}
	sub, accounts, services := subordinateIDs, accountIDs, nameServices
	t.Cleanup(func() { subordinateIDs, accountIDs, nameServices = sub, accounts, services })
	subordinateIDs = []string{write("subuid", subuid), write("subgid", subgid)}
	accountIDs = []string{write("passwd", passwd), write("group", "root:x:0:\n")}
	nameServices = filepath.Join(dir, "nsswitch.conf")
}

func reservedLine(first int) string {
	return chatAccount + ":" + strconv.Itoa(first) + ":" + strconv.Itoa(chatBlocks*chatIDCount) + "\n"
}

func TestReservedChatIDs(t *testing.T) {
	good := reservedLine(firstChatID)
	for name, c := range map[string]struct {
		subuid, subgid string
		want           int
	}{
		"both files agree":              {"someone:100000:65536\n" + good, good, firstChatID},
		"a machine that never had them": {"someone:100000:65536\n", "", 0},
		"only one file has them":        {good, "", 0},
		"the files disagree":            {good, reservedLine(firstChatID + chatBlocks*chatIDCount), 0},
		"ids of ordinary accounts":      {reservedLine(1 << 16), reservedLine(1 << 16), 0},
		"not where a block begins":      {reservedLine(firstChatID + 1), reservedLine(firstChatID + 1), 0},
		"fewer than SAM reserves": {chatAccount + ":268435456:65536\n",
			chatAccount + ":268435456:65536\n", 0},
	} {
		t.Run(name, func(t *testing.T) {
			testAccounts(t, c.subuid, c.subgid, "root:x:0:0::/root:/bin/sh\n")
			if got, err := reservedChatIDs(); err != nil || got != c.want {
				t.Errorf("got %d %v, want %d", got, err, c.want)
			}
		})
	}
	// What others wrote there must not stop a machine that never had chats with ids of their own.
	testAccounts(t, "broken line\nsomeone:x:y\n", "", "")
	if got, err := reservedChatIDs(); err != nil || got != 0 {
		t.Errorf("a line about something else: %d %v", got, err)
	}
	testAccounts(t, chatAccount+":x:y\n", "", "")
	if _, err := reservedChatIDs(); err == nil {
		t.Error("a broken entry of SAM's own counted as no ids")
	}
	testAccounts(t, "broken line\n", "", "")
	if _, err := freeChatIDs(); err == nil {
		t.Error("ids were chosen without knowing which are taken")
	}
}

// A block is not free while an account has it, nor while a chat's files move to the chat's next workspace.
func TestClaimChatIDsSkipsWhatIsTaken(t *testing.T) {
	block := func(n int) int { return firstChatID + n*chatIDCount }
	passwd := chatUser(block(0)) + ":x:" + strconv.Itoa(block(0)) + ":1::/:/bin/false\n" +
		"someone:x:" + strconv.Itoa(block(1)) + ":1::/:/bin/false\n"
	testAccounts(t, reservedLine(firstChatID), reservedLine(firstChatID), passwd)
	if users, err := chatUsers(); err != nil || !slices.Equal(users, []int{block(0)}) {
		t.Errorf("accounts of chats: %v %v", users, err)
	}
	if runtime.GOOS != "linux" || os.Geteuid() != 0 {
		t.Skip("only on Linux, and only root can give a folder to another user")
	}
	layout := Layout{Root: t.TempDir()}
	asleep, begins := layout.SlotDir("ASLEEP"), layout.SlotDir("NEW")
	// An older SAM release gave the sleeping chat's folder to user 1000. It keeps its block all the same.
	if err := errors.Join(os.MkdirAll(layout.State(), 0o700), os.MkdirAll(asleep, 0o700), os.MkdirAll(begins, 0o700), os.Chown(asleep, slotUserID, slotUserID),
		unix.Lsetxattr(asleep, chatIDsAttribute, []byte(strconv.Itoa(block(1))), 0)); err != nil {
		t.Fatal(err)
	}
	if at, err := (containerLauncher{layout: layout}).Prepare(t.Context(), asleep); err != nil || at.UserID != block(1)+slotUserID {
		t.Errorf("a chat lost its ids to an older release: %d %v", at.UserID, err)
	}
	numbering.Lock()
	otherDone, err := layout.waitFor(chatIDsLock) // as another process does
	if err != nil {
		t.Fatal(err)
	}
	claimed := make(chan int, 1)
	go func() {
		first, err := layout.claimChatIDs(begins)
		if err != nil {
			t.Error(err)
		}
		claimed <- first
	}()
	for why, next := range []func(){numbering.Unlock, otherDone} {
		select {
		case first := <-claimed:
			t.Fatalf("block %d was chosen while files could move or another process chose (%d)", first, why)
		case <-time.After(50 * time.Millisecond):
		}
		next()
	}
	if first := <-claimed; first != block(2) {
		t.Errorf("got %d, want %d", first, block(2))
	}

	// What a chat left running keeps its block from the next one.
	left := exec.Command("sleep", "60")
	left.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: uint32(block(3) + 7), Gid: uint32(block(3) + 7)}}
	if err := left.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = left.Process.Kill(); _ = left.Wait() }()
	next := layout.SlotDir("NEXT")
	if err := os.Mkdir(next, 0o700); err != nil {
		t.Fatal(err)
	}
	if first, err := layout.claimChatIDs(next); err != nil || first != block(4) {
		t.Errorf("got %d %v, want %d", first, err, block(4))
	}
	// Its removal does not count as done either.
	short, cancel := context.WithTimeout(t.Context(), 200*time.Millisecond)
	defer cancel()
	if err := noChatProcesses(short, block(3)); err == nil {
		t.Error("a chat counted as ended while a process of it runs")
	}

	testAccounts(t, "", "", "")
	unreserved := layout.SlotDir("UNRESERVED")
	if err := os.Mkdir(unreserved, 0o700); err != nil {
		t.Fatal(err)
	}
	if first, err := layout.claimChatIDs(unreserved); err == nil {
		t.Errorf("without a reservation it chose %d", first)
	}
	if owner, err := ownerOf(unreserved); err != nil || owner != 0 {
		t.Errorf("a chat that got no ids has the folder of %d %v", owner, err)
	}
}

func TestCheckChatIDs(t *testing.T) {
	testAccounts(t, reservedLine(firstChatID), reservedLine(firstChatID), "")
	if err := errors.Join(checkChatIDs(0), checkChatIDs(firstChatID+chatIDCount)); err != nil {
		t.Errorf("chats as they should be: %v", err)
	}
	if err := checkChatIDs(firstChatID + chatBlocks*chatIDCount); err == nil {
		t.Error("a block that is not reserved was accepted")
	}
	testAccounts(t, "", "", "")
	if err := checkChatIDs(firstChatID); err == nil || !strings.Contains(err.Error(), chatAccount) {
		t.Errorf("without a reservation: %v", err)
	}
}

func TestCloseToChats(t *testing.T) {
	root := t.TempDir()
	open, program := filepath.Join(root, "certs", "client"), filepath.Join(root, "certs", "program")
	outside := filepath.Join(t.TempDir(), "outside")
	if err := errors.Join(os.MkdirAll(open, 0o755), os.WriteFile(program, nil, 0o755), os.WriteFile(outside, nil, 0o600), os.Chmod(outside, 0o666),
		os.Chmod(filepath.Dir(open), 0o777|os.ModeSticky), os.Chmod(open, 0o777|os.ModeSticky), os.Chmod(program, 0o775|os.ModeSetuid),
		os.Symlink(outside, filepath.Join(root, "link"))); err != nil {
		t.Fatal(err)
	}
	if err := closeToChats(root); err != nil {
		t.Fatal(err)
	}
	for path, want := range map[string]os.FileMode{open: 0o755 | os.ModeSticky | os.ModeDir, filepath.Dir(open): 0o755 | os.ModeSticky | os.ModeDir,
		program: 0o755 | os.ModeSetuid, outside: 0o666} {
		if info, err := os.Lstat(path); err != nil || info.Mode() != want {
			t.Errorf("%s: %v %v, want %v", path, info.Mode(), err, want)
		}
	}
}

func TestDirectoryServices(t *testing.T) {
	before := sssdSettings
	t.Cleanup(func() { sssdSettings = before })
	dir := t.TempDir()
	sssdSettings = []string{filepath.Join(dir, "sssd.conf"), filepath.Join(dir, "conf.d", "*.conf")}
	file := filepath.Join(dir, "nsswitch.conf")
	check := func(content string, want ...string) {
		t.Helper()
		if err := os.WriteFile(file, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
		if got := directoryServices(file); !slices.Equal(got, want) {
			t.Errorf("%q: got %v, want %v", content, got, want)
		}
	}
	const fedora = "passwd: files sss systemd\ngroup: files [SUCCESS=merge] sss systemd\nnetgroup: sss nis\n"
	check("# passwd: ldap\npasswd:   files systemd # ldap\nnetgroup: nis\n")
	check(fedora)
	check("passwd: files ldap\ngroup: files winbind ldap\n", "ldap", "winbind")
	check("passwd: compat\ngroup: files [NOTFOUND=return UNAVAIL=continue] altfiles\nsubid: something-new\n", "compat", "altfiles", "something-new")
	if err := os.WriteFile(sssdSettings[0], nil, 0o600); err != nil {
		t.Fatal(err)
	}
	check(fedora, "sss")
	if got := directoryServices(filepath.Join(dir, "none")); got != nil {
		t.Errorf("without the file: %v", got)
	}
	if got := directoryServices(dir); len(got) != 1 {
		t.Errorf("a file that cannot be read: %v", got)
	}
}

// fakePrograms are the only ones that the test finds.
func fakePrograms(t *testing.T, scripts map[string]string) {
	t.Helper()
	dir := t.TempDir()
	for name, script := range scripts {
		if err := os.WriteFile(filepath.Join(dir, name), []byte("#!/bin/sh\n"+script+"\n"), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", dir)
}

// The service names these paths. Without them no chat's Docker starts.
func TestArrangeChatEngine(t *testing.T) {
	image := t.TempDir()
	programs := filepath.Join(image, "usr/local/bin")
	if err := errors.Join(os.MkdirAll(programs, 0o755), os.WriteFile(filepath.Join(programs, "rootlesskit"), []byte("it"), 0o755)); err != nil {
		t.Fatal(err)
	}
	if err := arrangeChatEngine(image); err != nil {
		t.Fatal(err)
	}
	if raw, err := os.ReadFile(filepath.Join(image, chatRootlessKit)); err != nil || string(raw) != "it" {
		t.Errorf("RootlessKit: %q %v", raw, err)
	}
	for _, path := range []string{chatengine.Inside, filepath.Join(filepath.Dir(chatengine.Inside), chatengine.PortProxy), "/engine", slotInside} {
		if !exists(filepath.Join(image, path)) {
			t.Errorf("%s is not there", path)
		}
	}
	if err := arrangeChatEngine(t.TempDir()); err == nil {
		t.Error("an image without RootlessKit was taken")
	}
}

func TestReserveChatIDsLeavesNothingAfterAFailure(t *testing.T) {
	testAccounts(t, "", "", "")
	fakePrograms(t, map[string]string{
		"useradd": "echo " + chatAccount + ":x:990:990::/:/bin/false >> " + accountIDs[0],
		"usermod": "echo refused >&2; exit 1",
		"userdel": ": > " + accountIDs[0],
	})
	if err := reserveChatIDs(t.Context()); err == nil || !strings.Contains(err.Error(), "refused") {
		t.Errorf("the failure was not told: %v", err)
	}
	if user, _, err := accountID(chatAccount); err != nil || user != 0 {
		t.Errorf("the account is still there: %d %v", user, err)
	}
}

func TestChatDockerMissingNamesEverythingAtOnce(t *testing.T) {
	fakePrograms(t, map[string]string{"systemctl": "echo 'systemd 249 (249.11)'", "tar": "", "useradd": ""})
	err := chatDockerMissing(t.Context())
	if err == nil {
		t.Fatal("a machine without the programs was accepted")
	}
	for _, want := range []string{"nothing was changed", `"systemd-run"`, `"usermod"`, `"groupdel"`, "systemd 255 or later (this is 249)"} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("does not name %s: %v", want, err)
		}
	}
	if strings.Contains(err.Error(), `"tar"`) {
		t.Errorf("names a program that is there: %v", err)
	}

	devices, services := chatDevices, nameServices
	t.Cleanup(func() { chatDevices, nameServices = devices, services })
	chatDevices = map[string]string{filepath.Join(t.TempDir(), "tun"): "the network"}
	nameServices = filepath.Join(t.TempDir(), "nsswitch.conf")
	if err := os.WriteFile(nameServices, []byte("passwd: files ldap\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := chatDockerMissing(t.Context()); err == nil || !strings.Contains(err.Error(), "for the network") || !strings.Contains(err.Error(), "from ldap") {
		t.Errorf("a missing device or accounts from elsewhere: %v", err)
	}
}

func TestFreeChatIDsAvoidsEveryAccount(t *testing.T) {
	const size = chatBlocks * chatIDCount
	next := func(n int) int { return firstChatID + n*size }
	for name, c := range map[string]struct {
		subuid, subgid, passwd string
		want                   int
	}{
		"an ordinary machine":              {"a:100000:65536\n# note\n\n", "a:100000:65536\n", "root:x:0:0::/:/bin/sh\n+@staff:::::\n", firstChatID},
		"ids handed out inside":            {"a:" + strconv.Itoa(next(0)+5) + ":10\n", "", "", next(1)},
		"ids that begin before and end in": {"a:" + strconv.Itoa(next(0)-10) + ":11\n", "", "", next(1)},
		"ids that end just before":         {"a:" + strconv.Itoa(next(0)-10) + ":10\n", "", "", next(0)},
		"group ids only":                   {"", "a:" + strconv.Itoa(next(0)) + ":" + strconv.Itoa(size) + "\n", "", next(1)},
		"an account inside":                {"", "", "x:x:" + strconv.Itoa(next(0)+7) + ":1::/:/bin/sh\n", next(1)},
	} {
		t.Run(name, func(t *testing.T) {
			testAccounts(t, c.subuid, c.subgid, c.passwd)
			if got, err := freeChatIDs(); err != nil || got != c.want {
				t.Errorf("got %d %v, want %d", got, err, c.want)
			}
		})
	}
	testAccounts(t, "all:0:4294967295\n", "", "")
	if got, err := freeChatIDs(); err == nil {
		t.Errorf("ids that another account has were chosen: %d", got)
	}
}

// Without the setting, or for a chat that began without it, nothing about a chat changes.
func TestChatsWithoutOwnDockerAreAsBefore(t *testing.T) {
	testAccounts(t, reservedLine(firstChatID), reservedLine(firstChatID), "")
	layout := Layout{Root: t.TempDir()}
	for _, own := range []bool{false, true} { // the folder belongs to an ordinary user, so the chat began before
		c := containerLauncher{layout: layout, ownDocker: own}
		dir := layout.SlotDir("W" + strconv.FormatBool(own))
		if os.Geteuid() == 0 && own {
			if err := os.MkdirAll(dir, 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.Chown(dir, slotUserID, slotUserID); err != nil {
				t.Fatal(err)
			}
		}
		at, err := c.Prepare(t.Context(), dir)
		if err != nil || at.UserID != slotUserID {
			t.Errorf("with the setting %t: user %d, %v", own, at.UserID, err)
		}
	}
	spec := launchSpec{WorkspaceID: "W1", Binary: layout.Binary(), Dir: layout.SlotDir("W1"), EnvFile: "/e"}
	args := strings.Join(containerLauncher{layout: layout}.slotArgs(spec), " ")
	if !strings.Contains(args, "--user 1000:1000 ") || strings.Contains(args, "/etc/passwd") || strings.Contains(args, layout.chatRun()) ||
		!strings.Contains(args, layout.Run()+":"+layout.Run()+":ro") {
		t.Errorf("a chat without its own Docker started differently: %s", args)
	}
}

func TestChatWithOwnDockerArguments(t *testing.T) {
	first := firstChatID + 3*chatIDCount
	layout := Layout{Root: "/opt/sam"}
	spec := launchSpec{WorkspaceID: "W1", Binary: layout.Binary(), Dir: "/opt/sam/slots/W1", EnvFile: "/e", FirstID: first}
	plain := containerLauncher{layout: layout, innerProfile: appArmorProfile}
	slot := plain.slotArgs(spec)
	agent := strconv.Itoa(first + slotUserID)
	for _, want := range []string{"--user " + agent + ":" + agent + " ", "--cap-drop ALL", "no-new-privileges",
		layout.chatRun() + ":" + layout.Run() + ":ro", layout.ChatDocker("W1") + "/agent-passwd:/etc/passwd:ro",
		layout.ChatDocker("W1") + "/agent-group:/etc/group:ro"} {
		if !strings.Contains(strings.Join(slot, " "), want) {
			t.Errorf("the agent's container lacks %q: %v", want, slot)
		}
	}
	if strings.Contains(strings.Join(slot, " "), layout.Run()+":"+layout.Run()) {
		t.Error("the agent's container has the socket of the other chats")
	}

	args := plain.chatEngineArgs(spec, "/run/docker/netns/abc")
	for _, want := range []string{"--unit=sam-chat-w1.service", "--property=User=sam-chat-4099", "--property=OOMPolicy=continue",
		"--property=NetworkNamespacePath=/run/docker/netns/abc", "--property=RootDirectory=" + layout.ChatEngine(false), "--property=ProtectProc=invisible",
		"--property=KillMode=control-group", "--disable-host-loopback", "--group=1000"} {
		if !slices.Contains(args, want) {
			t.Errorf("the service lacks %q", want)
		}
	}
	// Asked for by name, the profile would not lift the restriction for this user on Ubuntu 26.04.
	if strings.Contains(strings.Join(args, " "), "AppArmor") || args[slices.Index(args, "--")+1] != chatRootlessKit ||
		!strings.Contains(appArmorProfileText, "profile "+appArmorProfile+" "+chatRootlessKit+" flags=(unconfined) {\n  userns,\n}") {
		t.Errorf("the AppArmor profile does not belong to the program that the service starts: %v", args)
	}
	if slices.Contains(args, "chat-engine-enter") {
		t.Error("without SELinux the service names a context")
	}
	// Each of these holds the chat somewhere. Only its two folders may be written to, and nothing of the
	// machine is mounted but these.
	own := layout.ChatDocker("W1")
	for _, want := range []string{"BindPaths=/opt/sam/slots/W1:/workspaces " + own + "/engine:/engine /sys:/sys",
		"BindReadOnlyPaths=" + own + "/passwd:/etc/passwd " + own + "/group:/etc/group " + own + "/subids:/etc/subuid " + own + "/subids:/etc/subgid " +
			own + "/resolv.conf:/etc/resolv.conf " + layout.Binary() + ":/sam/vm-agent",
		"TemporaryFileSystem=/tmp:mode=1777 /var/tmp:mode=1777 /home:mode=0755 /dev/shm:mode=1777", "InaccessiblePaths=-/dev/mqueue",
		"PrivateIPC=yes", "MountAPIVFS=yes", "DevicePolicy=closed", "DeviceAllow=/dev/net/tun rw", "DeviceAllow=/dev/fuse rw",
		"CapabilityBoundingSet=CAP_SETUID CAP_SETGID", "IPAddressDeny=169.254.0.0/16 100.100.100.200 192.0.0.192 fd00:ec2::254 fd20:ce::254",
		"TasksMax=" + slotProcessLimit, "Delegate=yes", "Restart=always", "Group=sam-chat-4099"} {
		if !slices.Contains(args, "--property="+want) {
			t.Errorf("the service lacks %q", want)
		}
	}
	mounts := slices.DeleteFunc(slices.Clone(args), func(arg string) bool { return !strings.Contains(arg, "Bind") })
	if len(mounts) != 2 {
		t.Errorf("more is mounted: %v", mounts)
	}
	labelled := containerLauncher{layout: layout, selinux: true}.chatEngineArgs(spec, "/n")
	at := slices.Index(labelled, "chat-engine-enter")
	if at < 0 || labelled[at+1] != chatEngineContext || slices.ContainsFunc(labelled, func(arg string) bool { return strings.Contains(arg, "AppArmor") }) {
		t.Errorf("under SELinux: %v", labelled)
	}
}

func TestChatDockerSwitchRefusals(t *testing.T) {
	layout := Layout{Root: t.TempDir()}
	for _, args := range [][]string{nil, {"maybe"}, {"on", "off"}} {
		if err := chatDockerSwitch(t.Context(), layout, "linux", args); err == nil || err.Error() != chatDockerUsageOf {
			t.Errorf("%v: %v", args, err)
		}
	}
	if err := chatDockerSwitch(t.Context(), layout, "darwin", []string{"on"}); err == nil || !strings.Contains(err.Error(), "only for Linux") {
		t.Errorf("on a Mac: %v", err)
	}
	for answer, want := range map[string]int{"systemd 255 (255.4-1ubuntu8)\n+PAM": 255, "systemd 259.1-1.fc44 (x)": 259, "": 0, "nonsense": 0} {
		if got := systemdVersion(answer); got != want {
			t.Errorf("%q is version %d, want %d", answer, got, want)
		}
	}
}

func TestChatProcesses(t *testing.T) {
	if !exists("/proc/self/status") {
		t.Skip("only Linux lists processes there")
	}
	me := os.Getuid()
	found, err := chatProcesses(me - me%chatIDCount)
	if err != nil || !slices.Contains(found, os.Getpid()) {
		t.Errorf("did not find this process: %v %v", found, err)
	}
	if found, err := chatProcesses(lastChatID); err != nil || len(found) != 0 {
		t.Errorf("found processes of ids that nobody has: %v %v", found, err)
	}
}
