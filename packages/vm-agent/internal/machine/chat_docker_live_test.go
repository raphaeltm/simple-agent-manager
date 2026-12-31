//go:build integration

package machine

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/resourcehistory"
)

// TestChatDockerOnRealMachine proves what chat_docker_engine.go says, on a machine that nothing else uses:
//
//	sudo env PATH="$PATH" go test -tags integration ./internal/machine -run ChatDockerOnRealMachine -v
func TestChatDockerOnRealMachine(t *testing.T) {
	if err := chatDockerMissing(t.Context()); err != nil {
		if os.Getenv("CI") != "" {
			t.Fatal(err) // the machine that must have it
		}
		t.Skip(err)
	}
	p := newContainerProofWith(t, true)
	if err := p.l.(containerLauncher).tryChatDocker(p.ctx); err != nil {
		t.Fatalf("the trial that switches it on: %v", err)
	}
	p.startSlots()
	p.checkUsage()
	p.checkIsolation()
	p.checkComposeUpPublishedPort()
	p.checkOwnDocker()
	p.checkChatsApart()
	p.checkSecretAndBroker()
	p.checkRestart()
	p.checkMachineRemoval()
	p.checkOwnDockerComesBack()
	if got, err := p.in("LIVE2", "(node -e 'require(\"http\").createServer((q,s)=>s.end(\"two\")).listen(3000)' >/dev/null 2>&1 &) ; sleep 1; curl -sf http://localhost:3000"); err != nil || got != "two" {
		t.Fatal("the recreated peer dev server did not answer")
	}
	p.checkChatKeepsIDs()
	p.checkSleepWake()
	p.checkNothingLeft()
}

func reserveLiveChatIDs(t *testing.T, ctx context.Context) {
	t.Helper()
	if reserved, err := reservedChatIDs(); err != nil || reserved != 0 {
		t.Fatalf("use a machine that never had chats with their own Docker: %d %v", reserved, err)
	}
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
		defer cancel()
		if err := removeChatDockers(cleanup); err != nil {
			t.Error(err)
		}
		if units, err := output(cleanup, "systemctl", "list-units", "--all", "--plain", "--no-legend", chatUnitPrefix+"*"); err != nil || units != "" {
			t.Errorf("services left behind: %q %v", units, err)
		}
		for _, file := range append(subordinateIDs, accountIDs...) {
			if content, err := os.ReadFile(file); err != nil || strings.Contains(string(content), chatUserPrefix[:8]) {
				t.Errorf("%s still names the chats' account (%v)", file, err)
			}
		}
	})
	if err := reserveChatIDs(ctx); err != nil {
		t.Fatal(err)
	}
}

func (p *containerProof) first(id string) int {
	p.t.Helper()
	first, err := chatIDs(p.layout.SlotDir(id))
	if err != nil || first == 0 {
		p.t.Fatalf("%s has no user ids of its own: %v", id, err)
	}
	return first
}

// checkOwnDocker is what a chat can do with it.
func (p *containerProof) checkOwnDocker() {
	const testcontainers = `docker run --rm -v /var/run/docker.sock:/var/run/docker.sock docker:29-cli docker version -f '{{.Server.Os}}'`
	for name, check := range map[string]struct{ script, want string }{
		"memory and processor limits hold":     {"docker run --rm --memory 64m --cpus 0.5 alpine sh -c 'cat /sys/fs/cgroup/memory.max; cut -d\" \" -f1 /sys/fs/cgroup/cpu.max' | tr '\\n' ' '", "67108864 50000 "},
		"a container out of memory ends alone": {"docker run --rm --memory 32m alpine sh -c 'tail /dev/zero' >/dev/null 2>&1; echo $? $(docker run --rm alpine echo still here)", "137 still here"},
		"the usual socket path works":          {testcontainers, "linux"},
		"a privileged container can mount":     {"docker run --rm --privileged alpine sh -c 'mount -t tmpfs x /mnt && echo mounted'", "mounted"},
		"Docker in Docker":                     {"docker run -d --privileged --name dind docker:29-dind >/dev/null && for i in $(seq 30); do docker exec dind docker info >/dev/null 2>&1 && break; sleep 1; done; docker exec dind docker run --rm alpine echo nested; docker rm -f dind >/dev/null", "nested"},
		"files have the right owners both ways": {`touch mine && docker run --rm -u 1000 -v $PWD:/w alpine sh -c 'rm /w/mine && mkdir /w/theirs && touch /w/theirs/x' && rm -r theirs && docker run --rm -v $PWD:/w alpine touch /w/byroot && stat -c %u byroot`,
			strconv.Itoa(p.first("LIVE1"))},
		"a published port for IPv4 only": {"docker run -d --name four -p 127.0.0.1:8099:80 nginx:alpine >/dev/null; sleep 1; curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8099; docker rm -f four >/dev/null", "200"},
		"a published port for IPv6":      {"docker run -d --name six -p 8098:80 nginx:alpine >/dev/null; sleep 1; curl -s -o /dev/null -w '%{http_code}' 'http://[::1]:8098'; docker rm -f six >/dev/null", "200"},
		"its port is free again":         {"docker run --rm -d --name four -p 8099:80 nginx:alpine >/dev/null; sleep 1; curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8099; docker rm -f four >/dev/null", "200"},
	} {
		p.t.Run(name, func(t *testing.T) {
			got, err := p.in("LIVE1", check.script)
			lines := strings.Split(got, "\n")
			if err != nil || strings.TrimSpace(lines[len(lines)-1]) != strings.TrimSpace(check.want) {
				t.Errorf("got %q (%v), want %q", got, err, check.want)
			}
		})
	}
}

// checkChatsApart is what a chat cannot do, tried by root of a privileged container of its own Docker with
// all that this Docker can see.
func (p *containerProof) checkChatsApart() {
	one, two := p.first("LIVE1"), p.first("LIVE2")
	if one == two {
		p.t.Fatal("two chats have the same user ids")
	}
	// The brackets keep the search from finding itself. Root of the machine does find these.
	const machineProcesses = `cat /proc/[0-9]*/cmdline | tr "\0" " " | grep -o "[s]am-ws-live2\|/[s]bin/init\|[s]ystemd-journald\|[s]shd" | sort -u | sed "s/^/SEEN /"`
	if seen, err := output(p.ctx, "sh", "-c", machineProcesses); err != nil || !strings.Contains(seen, "SEEN systemd-journald") {
		p.t.Errorf("the search for the machine's processes finds nothing even as root: %q %v", seen, err)
	}
	// The other chat's root writes wherever its Docker lets it. Only its own folders keep that.
	if got, err := p.in("LIVE2", `docker run --rm --privileged -v /:/m alpine sh -c 'find /m -xdev -type d 2>/dev/null | while read -r d; do touch "$d/left-by-two" 2>/dev/null; done; test -e /m/tmp/left-by-two && echo wrote'`); err != nil || got != "wrote" {
		p.t.Errorf("the other chat wrote nothing: %q %v", got, err)
	}
	other := filepath.Join(p.layout.SlotDir("LIVE2"), "run", "docker.sock")
	if err := command(p.ctx, "docker", "--host", "unix://"+other, "version"); err != nil {
		p.t.Errorf("the other chat's Docker does not answer root there either: %v", err)
	}
	p.checkMetadataBlocks()
	host := "docker run --rm --privileged --pid=host --network=host --ipc=host --uts=host --cgroupns=host -v /:/m alpine "
	for name, check := range map[string]struct{ script, want string }{
		"sees no process but its own Docker's": {host + "sh -c '" + machineProcesses + "; echo end'", "end"},
		"sees none of the machine's files":     {host + "sh -c 'ls /m" + p.layout.Root + " /m/home/* /m/root/* 2>/dev/null | wc -l; test -e " + p.sentinel + " && echo SEEN; test -e /m" + p.sentinel + " && echo SEEN; echo end'", "0\nend"},
		"cannot leave shared memory":           {host + "sh -c 'echo x > /m/dev/shm/sam-left && echo written'", "written"},
		"has no cloud metadata":                {host + "sh -c 'wget -q -T 3 -O- http://169.254.169.254/ || echo unreachable' 2>/dev/null", "unreachable"},
		"cannot change the kernel":             {host + "sh -c 'for f in sys/kernel/core_pattern sys/kernel/printk sysrq-trigger; do (echo 4 > /proc/$f) 2>/dev/null && echo SEEN $f; done; echo end'", "end"},
		"cannot reach the other's Docker":      {"docker -H unix://" + other + " version >/dev/null 2>&1 && echo SEEN; " + host + "sh -c 'ls " + other + " /m" + other + " 2>/dev/null | sed \"s/^/SEEN /\"; echo end'", "end"},
		"sees nothing that the other left":     {host + "sh -c 'find /m -xdev -name left-by-two 2>/dev/null; echo end'", "end"},
		"cannot see the agent's own secret":    {host + "sh -c 'cat /proc/[0-9]*/environ | tr \"\\0\" \"\\n\" | grep -c CALLBACK_TOKEN' || true", "0"},
	} {
		p.t.Run(name, func(t *testing.T) {
			got, err := p.in("LIVE1", check.script)
			if err != nil || got != check.want {
				t.Errorf("got %q (%v), want %q", got, err, check.want)
			}
		})
	}
	if exists("/dev/shm/sam-left") {
		p.t.Error("a chat left a file in the machine's shared memory")
	}
	if left, err := output(p.ctx, "find", p.layout.chatEngines(), "-name", "left-by-two", "-print", "-quit"); err != nil || left != "" {
		p.t.Errorf("a chat changed the programs of all chats: %q %v", left, err)
	}
	// All of it runs as the chat's own ids, in the chat's own service.
	pids, err := chatProcesses(one)
	if err != nil || len(pids) < 5 {
		p.t.Errorf("processes of the first chat: %v %v", pids, err)
	}
	for _, pid := range pids {
		group, err := os.ReadFile(filepath.Join("/proc", strconv.Itoa(pid), "cgroup"))
		if err == nil && !strings.Contains(string(group), chatUnit("LIVE1")) && !strings.Contains(string(group), "docker") {
			p.t.Errorf("process %d of the chat runs outside its service: %s", pid, group)
		}
	}
}

// checkMetadataBlocks: the network refuses it, and the service of the chat's Docker does too.
func (p *containerProof) checkMetadataBlocks() {
	pid, err := output(p.ctx, "docker", "inspect", "--format", "{{.State.Pid}}", slotContainer("LIVE1"))
	if err != nil {
		p.t.Fatal(err)
	}
	route := func(to ...string) error {
		return command(p.ctx, "nsenter", append([]string{"--target", pid, "--net", "ip", "route", "get"}, to...)...)
	}
	for _, address := range append([]string{"169.254.169.254"}, otherMetadata...) {
		if route(address) == nil {
			p.t.Errorf("the chat's network leads to %s", address)
		}
	}
	if route(azureWireServer, "ipproto", "tcp") == nil {
		p.t.Error("the chat's network leads to Azure's settings")
	}
	if err := errors.Join(route(azureWireServer, "ipproto", "udp"), route("1.1.1.1")); err != nil {
		p.t.Errorf("more is blocked than should be: %v", err)
	}
	denied, err := output(p.ctx, "systemctl", "show", "--property=IPAddressDeny", "--value", chatUnit("LIVE1"))
	if err != nil || !strings.Contains(denied, "169.254.0.0/16") || !strings.Contains(denied, "fd00:ec2::254") {
		p.t.Errorf("the service refuses %q %v", denied, err)
	}
	// What a release does that knows nothing about such chats.
	if err := command(p.ctx, "docker", "run", "--rm", "--network", slotContainer("LIVE1"), "alpine", "true"); err == nil {
		p.t.Error("an older release could start this chat without its user ids")
	}
}

// checkChatKeepsIDs: a chat that began without the setting goes on without, and one with it goes on with it.
func (p *containerProof) checkChatKeepsIDs() {
	t, before := p.t, p.first("LIVE2")
	c := p.l.(containerLauncher)
	c.ownDocker = false
	at, err := c.Prepare(p.ctx, p.layout.SlotDir("LIVE2"))
	if err != nil || at.UserID != before+slotUserID {
		t.Errorf("a chat lost its user ids with the setting: %d %v", at.UserID, err)
	}
	old := p.layout.SlotDir("OLD")
	if err := errors.Join(os.Mkdir(old, 0o700), os.Chown(old, slotUserID, slotUserID)); err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(old)
	c.ownDocker = true
	if at, err := c.Prepare(p.ctx, old); err != nil || at.UserID != slotUserID {
		t.Errorf("a chat from before got user ids of its own: %d %v", at.UserID, err)
	}
	// Switched off, while the service still runs that started with it on.
	fresh := p.layout.SlotDir("FRESH")
	defer os.RemoveAll(fresh)
	if err := os.Remove(p.layout.chatDockerSetting()); err != nil {
		t.Fatal(err)
	}
	if at, err := c.Prepare(p.ctx, fresh); err != nil || at.UserID != slotUserID {
		t.Errorf("a chat got user ids of its own with that switched off: %d %v", at.UserID, err)
	}
	if err := writePrivate(p.layout.chatDockerSetting(), nil); err != nil {
		t.Fatal(err)
	}
}

// checkOwnDockerEnded is for a chat that sleeps or was stopped: its files stay, nothing of it runs.
func (p *containerProof) checkOwnDockerEnded(id string) {
	if !p.ownDocker {
		return
	}
	if pids, err := chatProcesses(p.first(id)); err != nil || len(pids) != 0 {
		p.t.Errorf("processes of %s still run: %v %v", id, pids, err)
	}
	if exists(filepath.Join(systemdSlice, chatUnit(id))) {
		p.t.Errorf("the Docker service of %s is still there", id)
	}
}

// checkOwnDockerComesBack: a chat never goes on without its Docker, whoever ended that.
func (p *containerProof) checkOwnDockerComesBack() {
	for name, end := range map[string]string{
		"its Docker was asked to end": "kill -TERM $(pgrep -u " + strconv.Itoa(p.first("LIVE2")) + " -x dockerd)",
		"its service was stopped":     "systemctl stop " + chatUnit("LIVE2"),
	} {
		if _, err := output(p.ctx, "sh", "-c", end); err != nil {
			p.t.Fatalf("%s: %v", name, err)
		}
		eventually(p.t, "a chat has Docker again after "+name, func() bool {
			p.r.slots.settle(p.ctx)
			got, err := p.in("LIVE2", "docker version -f '{{.Server.Os}}'")
			return err == nil && got == "linux"
		})
	}
}

// checkNothingLeft deletes a chat that tries to stay, through the path SAM's deletion takes.
func (p *containerProof) checkNothingLeft() {
	t, first := p.t, p.first("LIVE2")
	if _, err := p.in("LIVE2", `docker run -d --restart always --name stays alpine sleep 100000 &&
(setsid nohup sleep 100001 >/dev/null 2>&1 &); docker run --rm --privileged --pid=host alpine sh -c '(setsid nohup sleep 100002 >/dev/null 2>&1 &); sleep 1'`); err != nil {
		t.Fatal(err)
	}
	if pids, err := chatProcesses(first); err != nil || len(pids) < 5 {
		t.Fatalf("processes before: %v %v", pids, err)
	}
	unit := filepath.Join(systemdSlice, chatUnit("LIVE2"))
	if _, err := resourcehistory.ReadCgroupCounters(unit); err != nil {
		t.Fatal(err)
	}
	// The machine's own file systems, not what other programs mounted.
	files := func() (string, error) {
		return output(p.ctx, "find", "/", "/tmp", "/var", "/dev/shm", "/run", "-xdev", "-uid", "+"+strconv.Itoa(first-1), "-uid", "-"+strconv.Itoa(first+chatIDCount), "-print", "-quit")
	}
	if found, err := files(); found == "" {
		t.Errorf("the search finds no files of a chat that has some: %v", err)
	}
	if err := errors.Join(p.r.slots.markDeleting("LIVE2", "", false), p.r.slots.remove(p.ctx, "LIVE2")); err != nil {
		t.Fatal(err)
	}
	if pids, err := chatProcesses(first); err != nil || len(pids) != 0 {
		t.Errorf("processes after its removal: %v %v", pids, err)
	}
	for _, path := range []string{unit, p.layout.SlotDir("LIVE2"), p.layout.ChatDocker("LIVE2")} {
		if exists(path) {
			t.Errorf("%s is still there", path)
		}
	}
	if user, group, err := accountID(chatUser(first)); err != nil || user != 0 || group != 0 {
		t.Errorf("the chat's account is still there: %d %d %v", user, group, err)
	}
	if found, err := files(); found != "" {
		t.Errorf("files of the ids from %d are left: %s %v", first, found, err)
	}
	if networks, err := output(p.ctx, "docker", "network", "ls", "--quiet", "--filter", "name="+slotContainer("LIVE2")); err != nil || networks != "" {
		t.Errorf("networks are left: %q %v", networks, err)
	}
}
