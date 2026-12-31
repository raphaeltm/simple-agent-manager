//go:build integration && darwin

package machine

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/childenv"
)

// TestAccountsOnARealMac proves what the commands only claim. It needs root, Apple's developer tools
// and an agent binary, and makes and deletes hidden users on the Mac it runs on:
//
//	GOOS=darwin GOARCH=arm64 go test -tags integration -c -o mac.test ./internal/machine
//	sudo SAM_AGENT_BINARY=$PWD/vm-agent-darwin-arm64 ./mac.test -test.run "^TestAccountsOnARealMac$" -test.v
func TestAccountsOnARealMac(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Fatal("run this as root")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 40*time.Minute)
	defer cancel()
	root, err := os.MkdirTemp("/opt", "sam-test-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(root) })
	layout := Layout{Root: root}
	if err := errors.Join(os.Chmod(root, 0o755), layout.create()); err != nil {
		t.Fatal(err)
	}
	if err := command(ctx, "/bin/cp", os.Getenv("SAM_AGENT_BINARY"), layout.Binary()); err != nil {
		t.Fatal(err)
	}
	made, err := newAccountLauncher(ctx, layout)
	if err != nil {
		t.Fatal(err)
	}
	l := made.(accountLauncher)
	// A metadata service that answers here, or a workspace that cannot reach it would prove nothing.
	if err := command(ctx, "/sbin/ifconfig", "lo0", "alias", "169.254.169.254", "255.255.255.255"); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = command(context.Background(), "/sbin/ifconfig", "lo0", "-alias", "169.254.169.254") })
	metadata := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte("credentials")) }))
	metadata.Listener.Close()
	if metadata.Listener, err = net.Listen("tcp", "169.254.169.254:0"); err != nil {
		t.Fatal(err)
	}
	metadata.Start()
	t.Cleanup(metadata.Close)
	if got, err := output(ctx, "/usr/bin/curl", "-s", "-m", "3", metadata.URL); got != "credentials" {
		t.Fatalf("the metadata service answers %q (%v)", got, err)
	}
	t.Cleanup(func() {
		if t.Failed() {
			_ = l.RemoveAll(context.Background())
		}
		names, err := output(context.Background(), "/usr/bin/dscl", ".", "-list", "/Users")
		if groups, _ := output(context.Background(), "/usr/bin/dscl", ".", "-list", "/Groups"); err != nil || strings.Contains(names+groups, accountPrefix) {
			t.Errorf("users are left behind: %v", err)
		}
	})
	timed := func(what string, work func() error) {
		t.Helper()
		began := time.Now()
		if err := work(); err != nil {
			t.Fatalf("%s: %v", what, err)
		}
		t.Logf("%s: %s", what, time.Since(began).Round(time.Millisecond))
	}
	timed("tools", func() error { return l.Tools(ctx) })
	// SAM's own build of Codex is for Linux. A Mac gets everything from npm.
	timed("agents", func() error { return l.Warm(ctx, "http://127.0.0.1:9") })

	r := newRigAt(t, l, layout)
	listener, err := listenForSlotsWith(ctx, layout, net.Listen)
	if err != nil {
		t.Fatal(err)
	}
	// What the broker answered: a call it accepts carries the slot's secret, so the agent has it.
	brokered := make(chan string, 100)
	serve := func(listener net.Listener) {
		_ = http.Serve(listener, http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
			answer := &brokerAnswer{ResponseWriter: w, status: http.StatusOK}
			r.broker.ServeHTTP(answer, req)
			select {
			case brokered <- req.URL.Path + " " + strconv.Itoa(answer.status):
			default:
			}
		}))
	}
	go serve(listener)
	start := func(slot *Slot, err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
		began := time.Now()
		if err := r.slots.start(ctx, slot); err != nil {
			logs, _ := os.ReadFile(layout.SlotLog(slot.WorkspaceID))
			t.Fatalf("%v\n%s", err, logs)
		}
		if err := r.slots.change(slot.WorkspaceID, handedOver); err != nil {
			t.Fatal(err)
		}
		t.Logf("%s answers after %s", slot.WorkspaceID, time.Since(began).Round(time.Millisecond))
	}
	for _, id := range []string{"LIVE1", "LIVE2"} {
		slot, _, err := r.slots.allocate(createRequest{WorkspaceID: id, ProjectID: "P"})
		start(slot, err)
	}
	command := func(id, script string) *exec.Cmd {
		number, err := l.number(layout.SlotDir(id))
		if err != nil {
			t.Fatal(err)
		}
		env, err := os.ReadFile(layout.SlotEnv(id))
		if err != nil {
			t.Fatal(err)
		}
		cmd := l.as(number, "/bin/bash", "-c", script)
		// As the agent starts a chat's programs: without the agent's own credential.
		cmd.Env = childenv.Filter(strings.Split(strings.TrimSpace(string(env)), "\n"))
		cmd.Dir = filepath.Join(layout.Chats(), strconv.Itoa(number), "work")
		return cmd
	}
	in := func(id, script string) (string, error) {
		out, err := command(id, script).Output()
		return strings.TrimSpace(string(out)), err
	}
	first, err := l.Prepare(t.Context(), layout.SlotDir("LIVE1"))
	if err != nil {
		t.Fatal(err)
	}
	second, err := l.Prepare(t.Context(), layout.SlotDir("LIVE2"))
	if err != nil {
		t.Fatal(err)
	}
	owner := os.Getenv("SUDO_USER")

	refused := " >/dev/null 2>&1 && echo allowed || echo refused"
	for name, check := range map[string]struct{ script, want string }{
		"has the shared agent at once":     {"claude --version >/dev/null && dirname $(command -v claude)", filepath.Join(layout.Agents(), "bin")},
		"cannot change the shared agent":   {"touch " + filepath.Join(layout.Agents(), "x") + refused, "refused"},
		"is a user of its own":             {"echo $(id -u) $(id -g) $(id -Gn | grep -cwE 'staff|admin|wheel')", strconv.Itoa(first.UserID) + " " + strconv.Itoa(first.UserID) + " 0"},
		"cannot become root":               {"sudo -n true" + refused, "refused"},
		"writes files":                     {"echo hi > a && cat a", "hi"},
		"reaches the internet":             {"curl -s -o /dev/null -w '%{http_code}' https://www.google.com/generate_204", "204"},
		"asks only SAM to sign in":         {"basename -a $(/usr/bin/git config --get-all credential.helper)", "git-credential-sam"},
		"uses Git without a wait":          {"/usr/bin/git init -q r && [ $SECONDS -lt 3 ] && echo quick || echo $SECONDS seconds", "quick"},
		"finds Homebrew's programs":        {"[ -x /opt/homebrew/bin/brew ] && command -v brew || echo /opt/homebrew/bin/brew", "/opt/homebrew/bin/brew"},
		"cannot see the machine's key":     {"ls " + layout.State() + refused, "refused"},
		"cannot list the chats":            {"ls " + layout.Chats() + refused, "refused"},
		"cannot see its neighbour":         {"ls " + second.Dir + refused, "refused"},
		"cannot signal its neighbour":      {"kill -0 $(pgrep -U " + strconv.Itoa(second.UserID) + " | head -1)" + refused, "refused"},
		"cannot see the owner's home":      {"ls ~" + owner + "/" + refused, "refused"},
		"cannot add a service of the Mac":  {"touch /Library/LaunchDaemons/x.plist" + refused, "refused"},
		"has no cloud metadata":            {"curl -s -m 3 " + metadata.URL + " || echo closed", "closed"},
		"can leave files in shared places": {"touch /tmp/sam-left /Users/Shared/sam-left && echo left", "left"},
	} {
		t.Run(name, func(t *testing.T) {
			if got, err := in("LIVE1", check.script); err != nil || got != check.want {
				t.Errorf("got %q (%v), want %q", got, err, check.want)
			}
		})
	}
	measuresUsage(t, r, "LIVE1", in)
	within(t, 30*time.Second, "the agent's secret is accepted by the broker", func() bool {
		select {
		case call := <-brokered:
			if !strings.HasPrefix(call, "/slots/LIVE") {
				t.Errorf("the broker got %s", call)
			}
			return strings.HasSuffix(call, " 200")
		default:
			return false
		}
	})
	secretIsKeptFromTheChat(t, r.slots, "LIVE1", command)
	// The broker passes a renewal on without the shielded marker: SAM does not renew a Mac's MCP token.
	renew := "/api/workspaces/LIVE1/mcp-token/renew"
	body := map[string]string{"nodeId": r.id.NodeID, "nodeToken": r.slots.get("LIVE1").Secret, "mcpToken": "mcp-LIVE1"}
	if got := call(r.broker, "POST", "/slots/LIVE1"+renew, "workspace-token", nil, body).Code; got != http.StatusOK {
		t.Errorf("renewal was not passed on: %d", got)
	} else if calls := r.sam.calls(renew); len(calls) == 0 || strings.Contains(calls[len(calls)-1].body, "slotSecretShielded") {
		t.Errorf("SAM was told a Mac slot is shielded: %v", calls)
	}

	go serve(onlyRunningChatsGetIn(t, l, in))

	// Its agent ends, and it puts others in the agent's place: a program of root's, and its neighbour.
	// macOS says who listens, so neither gets what is meant for it, and the agent starts again.
	for _, stranger := range []string{layout.BrokerSocket(), l.socket(second.UserID - firstUserID)} {
		if err := l.kill(ctx, first.UserID-firstUserID); err != nil {
			t.Fatal(err)
		}
		if _, err := in("LIVE1", "ln -sfn "+stranger+" ../run/agent.sock"); err != nil {
			t.Fatal(err)
		}
		if conn, err := net.Dial("unix", stranger); err != nil {
			t.Fatalf("nobody listens there, so this proves nothing: %v", err)
		} else {
			conn.Close()
		}
		if conn, err := l.Dial(ctx, accountName(first.UserID-firstUserID)+":80"); !errors.Is(err, errStranger) {
			t.Errorf("%s was taken for LIVE1: %v %v", stranger, conn, err)
		}
		if address, err := l.Address(ctx, "LIVE1"); err != nil || address != "" {
			t.Errorf("LIVE1 seems to run: %q %v", address, err)
		}
	}
	// Everyone may give a file of root another name. That must not make it theirs.
	system := filepath.Join(root, "system")
	if err := errors.Join(os.Mkdir(system, 0o755), os.WriteFile(filepath.Join(system, "file"), []byte("root"), 0o600)); err != nil {
		t.Fatal(err)
	}
	ownerOf := func(path string) string {
		owner, err := output(ctx, "/usr/bin/stat", "-f", "%u", path)
		if err != nil {
			t.Error(err)
		}
		return owner
	}
	if _, err := in("LIVE1", "mkdir ../gift && touch ../gift/own && ln "+system+"/file ../gift/file && ln -s "+system+" ../gift/link"); err != nil {
		t.Fatal(err)
	}
	gift, nobody := filepath.Join(first.Dir, "gift"), firstUserID+accountLimit-1
	for _, name := range []string{"file", "link"} {
		if err := giveFolder(filepath.Join(gift, name), nobody); err != nil {
			t.Error(err)
		}
	}
	if err := give(ctx, strconv.Itoa(nobody), gift); err != nil {
		t.Error(err)
	}
	if ownerOf(system) != "0" || ownerOf(filepath.Join(system, "file")) != "0" || ownerOf(filepath.Join(gift, "own")) != strconv.Itoa(nobody) || ownerOf(gift) != strconv.Itoa(nobody) {
		t.Error("the wrong files were given away")
	}
	// The start writes Apple's answers there, and this never takes them.
	if _, err := in("LIVE1", "cd $(getconf DARWIN_USER_TEMP_DIR) && rm -f xcrun_db && mkfifo xcrun_db"); err != nil {
		t.Fatal(err)
	}
	r.slots.settle(ctx)
	within(t, time.Minute, "the workspace is back with its files", func() bool {
		address, err := l.Address(ctx, "LIVE1")
		got, _ := in("LIVE1", "cat a")
		return err == nil && address != "" && got == "hi"
	})
	// The agent that came back got its secret the same way, and ending it with SIGQUIT leaves no core.
	secretIsKeptFromTheChat(t, r.slots, "LIVE1", command)
	noCoreFromTheAgent(t, r.slots, "LIVE1", command)

	// Asleep: no process is left, not even one that launchd or cron would start again.
	if _, err := in("LIVE1", "(nohup sleep 9999 >/dev/null 2>&1 &); mkdir -p ~/Library/Caches/big && echo x > ~/Library/Caches/big/x"); err != nil {
		t.Fatal(err)
	}
	timed("going to sleep", func() error {
		return errors.Join(r.slots.markDeleting("LIVE1", "", true), r.slots.remove(ctx, "LIVE1"))
	})
	if left, _ := output(ctx, "/usr/bin/pgrep", "-U", strconv.Itoa(first.UserID)); left != "" {
		t.Errorf("a sleeping workspace still runs %q", left)
	}
	for _, path := range []string{layout.Chats(), layout.BrokerSocket()} {
		if users, err := (macEntries{}).List(ctx, path); err != nil || !slices.Equal(users, []string{accountName(second.UserID - firstUserID)}) {
			t.Errorf("while one workspace sleeps, %s is open to %v (%v)", path, users, err)
		}
	}
	r.slots.tidy(ctx, keptRules{Days: 7, DiskPercent: 100})
	if kept := r.slots.kept(); len(kept) != 1 || kept[0].Bytes < 4096 {
		t.Errorf("kept: %+v", kept)
	}
	r.slots.dropCaches(ctx, r.slots.sleeping("LIVE1"))
	if exists(filepath.Join(first.Dir, "home", "Library", "Caches", "big")) {
		t.Error("caches are left")
	}
	woken, _, err := r.slots.allocate(createRequest{WorkspaceID: "LIVE3", ProjectID: "P", Continues: "LIVE1"})
	if err != nil {
		t.Fatal(err)
	}
	start(r.slots.continueFiles(ctx, woken))
	if got, err := in("LIVE3", "cat a && pwd && id -u && echo $WORKSPACE_FILES_KEPT"); err != nil || got != "hi\n"+first.Dir+"/work\n"+strconv.Itoa(first.UserID)+"\ntrue" {
		t.Errorf("the woken workspace: %q %v", got, err)
	}

	// The chat ends: its folder, its user and what it left elsewhere are gone, and the others are not.
	timed("deleting", func() error { return r.slots.remove(ctx, "LIVE3") })
	r.slots.tidy(ctx, keptRules{Days: 7, Forget: []string{"LIVE1"}})
	for _, path := range []string{layout.SlotDir("LIVE1"), layout.SlotDir("LIVE3"), first.Dir, "/tmp/sam-left", "/Users/Shared/sam-left"} {
		if exists(path) {
			t.Errorf("%s is left", path)
		}
	}
	if address, err := l.Address(ctx, "LIVE2"); err != nil || address == "" {
		t.Errorf("deleting one workspace disturbed another: %q %v", address, err)
	}
	if err := l.RemoveAll(ctx); err != nil {
		t.Error(err)
	}
}

// onlyRunningChatsGetIn makes the Mac what an earlier version of SAM left, with chats that run, and starts
// the service anew. It returns the service's new socket, which nobody serves yet.
func onlyRunningChatsGetIn(t *testing.T, l accountLauncher, in func(id, script string) (string, error)) net.Listener {
	t.Helper()
	ctx, socket, chats := t.Context(), l.layout.BrokerSocket(), l.layout.Chats()
	number, err := l.number(l.layout.SlotDir("LIVE1"))
	if err != nil {
		t.Fatal(err)
	}
	// curl's 7 is a connection that was not made. A socket that takes it and says nothing is a 28.
	connect := "/usr/bin/curl -s -m 2 -o /dev/null --unix-socket " + socket + " http://sam/; [ $? = 7 ] && echo refused || echo connected"
	enter := "/bin/test -x " + filepath.Join(chats, strconv.Itoa(number)) + " && echo entered || echo refused"
	see := "/usr/bin/stat " + filepath.Join(chats, strconv.Itoa(number)) + " >/dev/null 2>&1 && echo seen || echo refused"
	// Every chat has a port for its own calls to SAM, which leads to the same socket. This is LIVE1's.
	// macOS drops what the packet filter blocks here, without an answer, so only the time tells: 0 is never connected.
	call := "[ $(/usr/bin/curl -s -m 2 -o /dev/null -w '%{time_connect}' http://127.0.0.1:" + strconv.Itoa(portsOf(number).Broker) +
		"/) = 0.000000 ] && echo refused || echo connected"
	strangers := func(when, want string) {
		t.Helper()
		for _, user := range []string{"nobody", os.Getenv("SUDO_USER")} {
			for _, script := range []string{connect, see, call} {
				got, err := output(ctx, "/usr/bin/sudo", "-u", user, "/bin/sh", "-c", script)
				if err != nil || (got == "refused") != (want == "refused") {
					t.Errorf("%s, %s: %q (%v), want %s: %s", when, user, got, err, want, script)
				}
			}
		}
	}
	running := func(when string) {
		t.Helper()
		for id, want := range map[string]string{"LIVE1": "connected", "LIVE2": "refused"} {
			if got, err := in(id, call); err != nil || got != want {
				t.Errorf("%s, %s and the port of LIVE1: %q (%v), want %s", when, id, got, err, want)
			}
		}
		for _, id := range []string{"LIVE1", "LIVE2"} {
			if got, err := in(id, connect); err != nil || got != "connected" {
				t.Errorf("%s, %s and the socket: %q (%v)", when, id, got, err)
			}
		}
		if got, err := in("LIVE1", enter); err != nil || got != "entered" {
			t.Errorf("%s, LIVE1 and its folder: %q (%v)", when, got, err)
		}
	}
	strangers("while chats run", "refused")
	running("while chats run")

	// As an earlier version left it. The entry is of a chat that ended while the service was away.
	if err := errors.Join(command(ctx, "/bin/chmod", "-N", chats, socket), os.Chmod(chats, 0o711), os.Chmod(socket, 0o666),
		l.createAccount(ctx, 9, noHome), macEntries{}.Add(ctx, chats, accountName(9), aclEnter),
		command(ctx, "/sbin/pfctl", "-a", samToolsAnchor(), "-F", "rules")); err != nil {
		t.Fatal(err)
	}
	strangers("before the update", "in")
	if _, err := newAccountLauncher(ctx, l.layout); err != nil {
		t.Fatal(err)
	}
	listener, err := listenForSlotsWith(ctx, l.layout, net.Listen)
	if err != nil {
		t.Fatal(err)
	}
	strangers("after the update", "refused")
	running("after the update")
	for _, path := range []string{chats, socket} {
		if users, err := (macEntries{}).List(ctx, path); err != nil || len(users) != 2 || slices.Contains(users, accountName(9)) {
			t.Errorf("after the update, %s is open to %v (%v)", path, users, err)
		}
	}
	return listener
}

type brokerAnswer struct {
	http.ResponseWriter
	status int
}

func (a *brokerAnswer) WriteHeader(status int) {
	a.status = status
	a.ResponseWriter.WriteHeader(status)
}
