package machine

import (
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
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
	sub, accounts := subordinateIDs, accountIDs
	t.Cleanup(func() { subordinateIDs, accountIDs = sub, accounts })
	subordinateIDs = []string{write("subuid", subuid), write("subgid", subgid)}
	accountIDs = []string{write("passwd", passwd), write("group", "root:x:0:\n")}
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
	testAccounts(t, "broken line\n", "", "")
	if _, err := reservedChatIDs(); err == nil {
		t.Error("an unreadable file counted as no ids")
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
		layout.chatRun() + ":" + layout.Run() + ":ro", layout.ChatDocker("W1") + "/agent-passwd:/etc/passwd:ro"} {
		if !strings.Contains(strings.Join(slot, " "), want) {
			t.Errorf("the agent's container lacks %q: %v", want, slot)
		}
	}
	if strings.Contains(strings.Join(slot, " "), layout.Run()+":"+layout.Run()) {
		t.Error("the agent's container has the socket of the other chats")
	}

	args := plain.chatEngineArgs(spec, "/run/docker/netns/abc")
	for _, want := range []string{"--unit=sam-chat-w1.service", "--property=User=sam-chat-4099", "--property=OOMPolicy=continue",
		"--property=NetworkNamespacePath=/run/docker/netns/abc", "--property=RootDirectory=" + layout.ChatEngine(), "--property=ProtectProc=invisible",
		"--property=KillMode=control-group", "--property=AppArmorProfile=" + appArmorProfile, "--disable-host-loopback", "--group=1000"} {
		if !slices.Contains(args, want) {
			t.Errorf("the service lacks %q", want)
		}
	}
	if slices.Contains(args, "chat-engine-enter") {
		t.Error("without SELinux the service names a context")
	}
	// Only the chat's two folders may be written to, and nothing of the machine is mounted but these.
	for _, arg := range args {
		if list, ok := strings.CutPrefix(arg, "--property=BindPaths="); ok &&
			list != "/opt/sam/slots/W1:/workspaces "+layout.ChatDocker("W1")+"/engine:/engine /sys:/sys" {
			t.Errorf("writable folders: %s", list)
		}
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
