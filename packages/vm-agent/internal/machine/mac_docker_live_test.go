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

	"golang.org/x/sys/unix"
)

// TestDockerOnARealMac switches Docker on and has two chats use it: one from before and one from after.
// It downloads Docker, and needs root, Apple's developer tools and an agent binary like
// TestAccountsOnARealMac.
func TestDockerOnARealMac(t *testing.T) {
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
	if err := errors.Join(os.Chmod(root, 0o755), layout.create(), command(ctx, "/bin/cp", os.Getenv("SAM_AGENT_BINARY"), layout.Binary())); err != nil {
		t.Fatal(err)
	}
	made, err := newAccountLauncher(ctx, layout)
	if err != nil {
		t.Fatal(err)
	}
	l, d := made.(accountLauncher), macDocker{layout}
	t.Cleanup(func() {
		if err := l.RemoveAll(context.Background()); err != nil {
			t.Error(err)
		}
		if names, err := output(context.Background(), "/usr/bin/dscl", ".", "-list", "/Users"); err != nil || strings.Contains(names, accountPrefix) || exists(d.service()) {
			t.Errorf("Docker or users are left behind: %v", err)
		}
	})
	if err := l.Tools(ctx); err != nil {
		t.Fatal(err)
	}
	// A metadata service that answers here, or a container that cannot reach it would prove nothing.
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
	r := newRigAt(t, l, layout)
	listener, err := listenForSlotsWith(ctx, layout, net.Listen)
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = http.Serve(listener, r.broker) }()
	start := func(id string) place {
		t.Helper()
		slot, _, err := r.slots.allocate(createRequest{WorkspaceID: id, ProjectID: "P"})
		if err == nil {
			err = r.slots.start(ctx, slot)
		}
		if err != nil {
			logs, _ := os.ReadFile(layout.SlotLog(id))
			t.Fatalf("%v\n%s", err, logs)
		}
		at, err := l.Prepare(t.Context(), layout.SlotDir(id))
		if err != nil {
			t.Fatal(err)
		}
		return at
	}
	in := func(id, script string) (string, error) {
		number, err := l.number(layout.SlotDir(id))
		if err != nil {
			t.Fatal(err)
		}
		env, err := os.ReadFile(layout.SlotEnv(id))
		if err != nil {
			t.Fatal(err)
		}
		cmd := l.as(number, "/bin/bash", "-c", "umask 077; "+script)
		if d.on() {
			d.admit(cmd)
		}
		cmd.Env, cmd.Dir = strings.Split(strings.TrimSpace(string(env)), "\n"), filepath.Join(layout.Chats(), strconv.Itoa(number), "work")
		out, err := cmd.CombinedOutput()
		return strings.TrimSpace(string(out)), err
	}
	check := func(id, name, script, want string) {
		t.Helper()
		began := time.Now()
		got, err := in(id, script)
		if last := got[strings.LastIndex(got, "\n")+1:]; last != want {
			t.Errorf("%s: %s: got %q (%v), want %q", id, name, tail(got, 700), err, want)
			return
		}
		t.Logf("%s: %s (%s)", id, name, time.Since(began).Round(time.Millisecond))
	}

	early := start("EARLY")
	check("EARLY", "has no Docker while it is off", "mkdir old && echo before > old/file; command -v docker || echo none", "none")
	// A file of root under another name in the chat's folder must not become the chat's.
	system := filepath.Join(root, "system")
	if err := errors.Join(os.Mkdir(system, 0o755), os.WriteFile(filepath.Join(system, "file"), []byte("root"), 0o600)); err != nil {
		t.Fatal(err)
	}
	if _, err := in("EARLY", "ln "+system+"/file old/roots"); err != nil {
		t.Fatal(err)
	}

	began := time.Now()
	if err := writeJSONFile(layout.Identity(), r.id); err != nil {
		t.Fatal(err)
	}
	// The service loads rules for each chat's SAM tools. This command does not know them, and leaves them.
	theirs := func() string {
		rules, err := output(ctx, "/sbin/pfctl", "-a", samToolsAnchor(), "-s", "rules")
		if err != nil {
			t.Fatal(err)
		}
		return rules
	}
	if err := loadPF(ctx, samToolsAnchor(), "block drop quick on lo0 proto tcp from any to any port 18999\n"); err != nil {
		t.Fatal(err)
	}
	before := theirs()
	if err := dockerCommand(ctx, layout, []string{"on", "--cpus", "4", "--memory", "4"}); err != nil {
		t.Fatal(err)
	}
	if now := theirs(); before == "" || now != before {
		t.Errorf("the rules for SAM tools were %q, and now are %q", before, now)
	}
	t.Logf("Docker is on after %s", time.Since(began).Round(time.Second))
	check("EARLY", "a running chat still gets to its folder and to SAM", "/bin/test -x "+early.Dir+"/work && /usr/bin/curl -s -m 2 -o /dev/null --unix-socket "+
		layout.BrokerSocket()+" http://sam/; [ $? = 7 ] && echo refused || echo connected", "connected")
	late := start("LATE")
	if err := r.slots.start(ctx, r.slots.get("EARLY")); err != nil { // as after a restart of the Mac
		t.Fatal(err)
	}
	if rights, err := output(ctx, "/bin/ls", "-le", filepath.Join(system, "file")); err != nil || strings.Contains(rights, "allow") {
		t.Errorf("a file of root was opened: %s %v", rights, err)
	}

	// The checks below start commands of their own. What the agent starts gets its groups from the agent.
	agent, err := output(ctx, "/usr/bin/pgrep", "-o", "-U", strconv.Itoa(late.UserID))
	if err != nil {
		t.Fatal(err)
	}
	pid, _ := strconv.Atoi(agent)
	if process, err := unix.SysctlKinfoProc("kern.proc.pid", pid); err != nil || !slices.Contains(process.Eproc.Ucred.Groups[:process.Eproc.Ucred.Ngroups], uint32(firstUserID+dockerNumber)) {
		t.Errorf("the chat's agent is not in Docker's group: %v", err)
	}

	const run = "docker run --rm --quiet "
	check("LATE", "Docker answers", "docker version --format '{{.Client.Version}}'", "29.10.2")
	check("LATE", "a container writes in the project", run+`-v "$PWD":/w alpine sh -c 'echo made > /w/from-container; mkdir /w/dir; echo x > /w/dir/x' && cat from-container`, "made")
	check("LATE", "the chat changes and deletes that", "echo more >> from-container && rm -rf dir && tail -1 from-container && rm from-container && ls | wc -l | tr -d ' '", "0")
	check("EARLY", "files from before Docker", run+`-v "$PWD":/w alpine cat /w/old/file`, "before")
	check("LATE", "a folder made just now", `mkdir -p a/b && echo deep > a/b/c && `+run+`-v "$PWD/a":/w alpine cat /w/b/c`, "deep")
	check("LATE", "a file moved in from the chat's temporary folder", `echo moved > "$TMPDIR/m" && mv "$TMPDIR/m" m && `+run+`-v "$PWD":/w alpine cat /w/m`, "moved")
	check("LATE", "a folder moved in from there", `mkdir "$TMPDIR/d" && echo inside > "$TMPDIR/d/f" && mv "$TMPDIR/d" d && `+run+`-v "$PWD":/w alpine cat /w/d/f`, "inside")
	check("LATE", "builds an image", `mkdir i && printf 'FROM alpine\nRUN --mount=type=cache,target=/c echo built > /built\nCOPY f /f\n' > i/Dockerfile && echo copied > i/f && docker build -q -t sam-test i >/dev/null && `+run+"sam-test cat /built /f | paste -sd ' ' -", "built copied")
	check("LATE", "an Intel image", run+"--platform linux/amd64 alpine uname -m", "x86_64")
	check("LATE", "installs npm packages", `mkdir n && `+run+`-v "$PWD/n":/w -w /w node:22-alpine sh -c 'npm init -y >/dev/null && npm i is-odd >/dev/null 2>&1' && node -p "require('./n/node_modules/is-odd')(3)" && rm -rf n && echo gone`, "gone")
	compose := `mkdir -p site && echo "$0 $WORKSPACE_ID" > site/index.html && printf 'services:\n  web:\n    image: nginx:alpine\n    ports: ["%s:80"]\n    volumes: ["./site:/usr/share/nginx/html","data:/data"]\nvolumes:\n  data:\n' $PORT > compose.yml && docker compose up -d --quiet-pull >/dev/null 2>&1; for i in 1 2 3 4 5 6 7 8 9 10; do curl -fsS http://127.0.0.1:$PORT/ 2>/dev/null && break; sleep 1; done | awk '{print $2}'`
	check("LATE", "Compose with a port", "PORT=18931; "+compose, "LATE")
	check("EARLY", "the same project in another chat", "PORT=18932; "+compose, "EARLY")
	check("LATE", "its service goes on", "curl -fsS http://127.0.0.1:18931/ | awk '{print $2}'", "LATE")
	// The help page warns of this, and says how to avoid it.
	check("LATE", "others on the network reach its port", `curl -fsS -m 5 "http://$(ipconfig getifaddr "$(route -n get default | awk '/interface:/ {print $2}')"):18931/" | awk '{print $2}'`, "LATE")
	check("LATE", "but not one that is only for the Mac", `docker run -d --quiet -p 127.0.0.1:18933:80 --name local nginx:alpine >/dev/null; sleep 2; curl -fsS -m 5 -o /dev/null http://127.0.0.1:18933/ && ! curl -fsS -m 5 -o /dev/null "http://$(ipconfig getifaddr "$(route -n get default | awk '/interface:/ {print $2}')"):18933/" 2>/dev/null && echo apart; docker rm -f local >/dev/null`, "apart")
	for name, folder := range map[string]string{"its own home": filepath.Join(late.Dir, "home"), "its own temporary folder": filepath.Join(late.Dir, "run"), "the other's home": filepath.Join(early.Dir, "home"),
		"the other's agent": filepath.Join(early.Dir, "run"), "the other's state": filepath.Join(early.Dir, "state")} {
		check("LATE", "no container sees "+name, run+"-v "+folder+":/o alpine ls -A /o >/dev/null 2>&1 && echo seen || echo closed", "closed")
	}
	check("LATE", "no container sees SAM's keys", run+"-v "+layout.State()+":/o alpine sh -c 'ls -A /o | wc -l'", "0")
	check("LATE", "no container sees the Mac's users", run+"-v /Users:/o alpine sh -c 'ls -A /o | wc -l'", "0")
	check("LATE", "a container reaches the internet", run+"alpine wget -qO /dev/null https://dl-cdn.alpinelinux.org/alpine/MIRRORS.txt && echo online", "online")
	ask := run + "alpine wget -qO- -T 3 " + metadata.URL + " 2>/dev/null || echo closed"
	check("LATE", "a container has no cloud metadata", ask, "closed")
	// Colima's network refuses such addresses too. SAM's rule covers what else runs as Docker's user.
	outside := func(want string) {
		t.Helper()
		if got, _ := l.as(dockerNumber, "/usr/bin/curl", "-s", "-m", "3", metadata.URL).Output(); string(got) != want {
			t.Errorf("Docker's user got %q from the metadata service, want %q", got, want)
		}
	}
	outside("")
	if err := command(ctx, "/sbin/pfctl", "-a", filterAnchor, "-F", "rules"); err != nil {
		t.Fatal(err)
	}
	outside("credentials")
	if _, err := newAccountLauncher(ctx, layout); err != nil {
		t.Fatal(err)
	}
	outside("")
	check("LATE", "the chat is no administrator", "id -Gn | grep -cw admin || true", "0")
	check("LATE", "is not Docker's user", "touch "+d.home()+"/x 2>/dev/null || echo refused", "refused")
	if groups, err := output(ctx, "/usr/bin/id", "-Gn", accountName(dockerNumber)); err != nil || slices.Contains(strings.Fields(groups), "admin") {
		t.Errorf("Docker's user is an administrator: %q %v", groups, err)
	}
	other, err := exec.CommandContext(ctx, "/usr/bin/sudo", "-u", "nobody", filepath.Join(d.client(), "docker"), "--host", "unix://"+d.socket(), "ps").CombinedOutput()
	if err == nil {
		t.Errorf("another user of the Mac may use Docker: %s", other)
	}
	processes, err := output(ctx, "/bin/ps", "-axo", "user=,comm=")
	if err != nil {
		t.Fatal(err)
	}
	seen := 0
	for line := range strings.Lines(processes) {
		if strings.Contains(line, "colima") || strings.Contains(line, "lima") {
			seen++
			if !strings.HasPrefix(line, accountName(dockerNumber)) {
				t.Errorf("Docker runs as another user: %s", line)
			}
		}
	}
	if seen == 0 {
		t.Errorf("Docker does not run:\n%s", processes)
	}

	// A program in a container is root there. What it leaves in the project must not be a way to become
	// Docker's user for a chat that runs it outside.
	check("LATE", "no container makes a program that runs as Docker's user", `cp /usr/bin/id who && chmod 755 who && `+run+`-v "$PWD":/w alpine sh -c 'cp /w/who /w/their; chown 0:0 /w/their; chmod 6755 /w/their; ls -ln /w/their' >&2; ls -ln their >&2; ./their >&2; ./their -u | grep -cx `+strconv.Itoa(firstUserID+dockerNumber), "0")

	// After a sleep the temporary folder is a new one, and the rights are still handed on.
	if err := errors.Join(l.Remove(ctx, "LATE"), stripSlot(late.Dir), r.slots.start(ctx, r.slots.get("LATE"))); err != nil {
		t.Fatal(err)
	}
	check("LATE", "after a sleep, a file moved in from the temporary folder", `echo awake > "$TMPDIR/m" && mv "$TMPDIR/m" m2 && `+run+`-v "$PWD":/w alpine cat /w/m2`, "awake")

	// Only Colima dies, and its virtual machine stays. launchd starts it again, and the chat has Docker back
	// by itself.
	if err := command(ctx, "/usr/bin/pkill", "-9", "-x", "-U", strconv.Itoa(firstUserID+dockerNumber), "colima"); err != nil {
		t.Fatal(err)
	}
	began = time.Now()
	within(t, 3*time.Minute, "Docker is back", func() bool {
		// Colima starts the service in the virtual machine once more before it says that it is done.
		log, _ := os.ReadFile(d.log())
		got, err := in("LATE", "docker info >/dev/null 2>&1 && echo ok")
		return err == nil && got == "ok" && strings.Count(string(log), colimaDone) == 2
	})
	t.Logf("Docker is back after %s", time.Since(began).Round(time.Second))
	// The Mac restarts: nothing of Docker runs, and launchd does not start it by itself. SAM's service does.
	if err := d.stop(ctx); err != nil {
		t.Fatal(err)
	}
	if err := errors.Join(d.renew(ctx), d.await(ctx)); err != nil {
		t.Fatal(err)
	}
	within(t, 3*time.Minute, "Docker is back after a restart", func() bool {
		log, _ := os.ReadFile(d.log())
		return strings.Count(string(log), colimaDone) == 3
	})
	check("LATE", "a container writes in the project again", run+`-v "$PWD":/w alpine sh -c 'echo again > /w/again' && cat again`, "again")

	// The chat ends, and with it what it started. The other's stays.
	if said, err := in("LATE", `docker run -d --quiet -v "$PWD":/w alpine sleep 9999 && docker compose up -d`); err != nil {
		t.Errorf("%v: %s", err, said)
	}
	if err := r.slots.remove(ctx, "LATE"); err != nil {
		t.Fatal(err)
	}
	project := composeProject("LATE")
	if left, err := d.ask(ctx, "ps", "--all", "--format", "{{.Names}} {{.Mounts}}"); err != nil || strings.Contains(left, project+"-") || strings.Contains(left, late.Dir) || !strings.Contains(left, composeProject("EARLY")+"-web-1") {
		t.Errorf("containers left: %q %v", left, err)
	}
	for _, kind := range []string{"volume", "network"} {
		if left, err := d.ask(ctx, kind, "ls", "--format", "{{.Name}}"); err != nil || strings.Contains(left, project+"_") || !strings.Contains(left, composeProject("EARLY")+"_") {
			t.Errorf("%ss left: %q %v", kind, left, err)
		}
	}
	// The next chat gets the same number.
	if next := start("NEXT"); next.Dir != late.Dir {
		t.Fatalf("the next chat is in %s", next.Dir)
	}
	check("NEXT", "a container writes in the next chat's project", run+`-v "$PWD":/w alpine sh -c 'echo next > /w/next' && cat next`, "next")

	// Docker is down while a chat ends. Its container comes back with Docker, so no other chat gets its
	// folder until that container is gone.
	gone := start("GONE")
	if said, err := in("GONE", `docker run -d --quiet --restart always -v "$PWD":/w alpine sh -c 'while :; do echo old > /w/old; sleep 1; done'`); err != nil {
		t.Errorf("%v: %s", err, said)
	}
	if err := errors.Join(d.stop(ctx), r.slots.remove(ctx, "GONE")); err != nil {
		t.Fatal(err)
	}
	if other := start("OTHER"); other.Dir == gone.Dir {
		t.Error("a new chat got a folder that a container may still have")
	}
	if err := errors.Join(d.renew(ctx), d.await(ctx)); err != nil {
		t.Fatal(err)
	}
	start("LAST")
	within(t, time.Minute, "what the chat left is gone", func() bool {
		left, err := d.ask(ctx, "ps", "--all", "--format", "{{.Mounts}}")
		return err == nil && !strings.Contains(left, gone.Dir) && !exists(d.note(gone.UserID-firstUserID))
	})
	if again := start("AGAIN"); again.Dir != gone.Dir {
		t.Errorf("the number is not used again: %s", again.Dir)
	}

	if err := dockerCommand(ctx, layout, []string{"off"}); err != nil {
		t.Fatal(err)
	}
	if left, _ := output(ctx, "/usr/bin/pgrep", "-U", strconv.Itoa(firstUserID+dockerNumber)); left != "" || exists(d.root()) || exists(d.service()) || d.on() {
		t.Errorf("Docker is still there: %q", left)
	}
	if address, err := l.Address(ctx, "EARLY"); err != nil || address == "" {
		t.Errorf("without Docker the chat ended: %q %v", address, err)
	}
	// SAM is uninstalled while Docker is on.
	if err := dockerCommand(ctx, layout, []string{"on"}); err != nil {
		t.Fatal(err)
	}
}
