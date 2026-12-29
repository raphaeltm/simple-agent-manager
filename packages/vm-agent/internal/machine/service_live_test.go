//go:build integration && darwin

package machine

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"encoding/xml"
	"errors"
	"io"
	"mime/multipart"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

// TestServiceOnARealMac installs SAM's service with the command a person runs, and takes chats through
// their life on it. Only launchd starts a service with the rights it has on a person's Mac: what a
// shell over SSH may delete there, the service may not. It needs a Mac without SAM, and two builds of
// the agent whose versions differ:
//
//	sudo SAM_AGENT_BINARY=$PWD/one SAM_AGENT_NEXT=$PWD/two ./mac.test -test.run ServiceOnARealMac -test.v
//
// With SAM_IOS_SCRIPT=testdata/mac/ios.sh a chat also builds, tests and starts an iPhone app, which
// leaves the most behind. That needs Xcode with an iOS Simulator, and XcodeGen.
func TestServiceOnARealMac(t *testing.T) {
	layout, service := Layout{Root: DefaultRoot}, launchdService{}
	if os.Geteuid() != 0 || exists(layout.Root) || exists(service.Path()) {
		t.Fatal("run this as root, on a Mac without SAM")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 40*time.Minute)
	defer cancel()
	binary, next := os.Getenv("SAM_AGENT_BINARY"), os.Getenv("SAM_AGENT_NEXT")
	versionOf := func(path string) string {
		version, err := output(ctx, path, "machine", "version")
		if err != nil {
			t.Fatal(err)
		}
		return version
	}
	oldVersion, newVersion := versionOf(binary), versionOf(next)
	nextContent, err := os.ReadFile(next)
	if err != nil || oldVersion == newVersion {
		t.Fatal("two different builds are needed", err)
	}

	const port = 18190
	// Stands in for the tunnel connector, which needs a tunnel.
	connector := "#!/bin/sh\nwhile :; do sleep 1; done\n"
	digest := sha256.Sum256([]byte(connector))
	sam := newFakeSAM(t)
	cloudflared := Connector{Version: "test", URL: sam.URL + "/cloudflared", SHA256: hex.EncodeToString(digest[:])}
	sam.files = map[string]string{"/cloudflared": connector, "/api/agent/download": string(nextContent)}
	answer := func(release string, kept keptRules) {
		sam.mu.Lock()
		defer sam.mu.Unlock()
		sam.answers = map[string]any{
			"/api/machines/enroll": Identity{NodeID: "NODE1", UserID: "user1", Name: "test Mac", RuntimeIncarnationID: "inc1",
				CallbackToken: testNodeToken, MachineKey: "key", ControlPlaneURL: sam.URL,
				Tunnel: Tunnel{Port: port, ConnectorToken: "none"}, Cloudflared: cloudflared},
			"/api/machines/NODE1/token": map[string]any{"callbackToken": testNodeToken, "agentRelease": release, "cloudflared": cloudflared, "kept": kept},
		}
	}
	week := keptRules{Days: 7, DiskPercent: 99}
	answer(oldVersion, week)

	helpers := map[string]string{"service": "^" + layout.Binary() + " machine run", "connector": "^/bin/sh " + layout.Cloudflared(), "connector's end": "read -r _ <&3", "caffeinate": "/usr/bin/caffeinate -s"}
	running := func(what string) []string {
		found, _ := output(ctx, "/usr/bin/pgrep", "-f", helpers[what])
		return strings.Fields(found)
	}
	oneOfEach := func(when string) {
		t.Helper()
		for what := range helpers {
			if !settles(func() bool { return len(running(what)) == 1 }) {
				t.Errorf("%s: %d processes of the %s", when, len(running(what)), what)
			}
		}
	}
	install := func() (string, error) {
		cmd := exec.CommandContext(ctx, binary, "machine", "install", "--url", sam.URL)
		cmd.Env = append(os.Environ(), "SAM_JOIN_CODE=code")
		out, err := cmd.CombinedOutput()
		return string(out), err
	}
	uninstall := func() error { return command(context.Background(), layout.Binary(), "machine", "uninstall") }
	t.Cleanup(func() {
		if exists(layout.Binary()) {
			if t.Failed() {
				logs, _ := os.ReadFile(layout.machineLog())
				t.Logf("%s", tail(string(logs), 6000))
			}
			_ = uninstall()
		}
	})
	if out, err := install(); err != nil {
		t.Fatalf("%v\n%s", err, out)
	} else {
		t.Log(out)
	}
	if out, err := install(); err == nil || !strings.Contains(out, "already registered") {
		t.Errorf("a second install: %v %s", err, out)
	}
	within(t, time.Minute, "the machine is ready", func() bool { return len(sam.calls("/api/nodes/NODE1/ready")) > 0 })
	oneOfEach("installed")

	workspace := ""
	ask := func(method, path, token, contentType string, body io.Reader) (int, string) {
		t.Helper()
		req, err := http.NewRequestWithContext(ctx, method, "http://127.0.0.1:"+strconv.Itoa(port)+path, body)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("X-SAM-Node-Id", "NODE1")
		req.Header.Set("X-SAM-Workspace-Id", workspace)
		req.Header.Set("Content-Type", contentType)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			return 0, err.Error()
		}
		defer resp.Body.Close()
		content, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, string(content)
	}
	send := func(method, path string, body map[string]any) (int, string) {
		t.Helper()
		content, _ := json.Marshal(body)
		return ask(method, path, sam.management(t, "NODE1", workspace, "user1"), "application/json", bytes.NewReader(content))
	}
	start := func(id, continues string) {
		t.Helper()
		workspace = id
		if status, body := send("POST", "/workspaces", map[string]any{"workspaceId": id, "projectId": "P", "callbackToken": "cb",
			"continuesWorkspaceId": continues}); status != http.StatusAccepted {
			t.Fatalf("create %s: %d %s", id, status, body)
		}
		within(t, preparedTimeout, id+" is ready", func() bool { return len(sam.calls("/api/workspaces/"+id+"/ready")) > 0 })
	}
	sleep := func() {
		t.Helper()
		body := map[string]any{"preservationExpiresAt": time.Now().Add(time.Hour).Format(time.RFC3339Nano)}
		for key, value := range deletion(workspace) {
			body[key] = value
		}
		body["deletionMode"] = "automatic"
		if status, answer := send("DELETE", "/workspaces/"+workspace+"/physical-deletion", body); status != http.StatusOK {
			t.Fatalf("sleep: %d %s", status, answer)
		}
	}
	start("LIVE1", "")

	// What the file browser asks for.
	viewer := func() string {
		token := jwt.NewWithClaims(jwt.SigningMethodRS256, jwt.MapClaims{"iss": sam.URL, "aud": "workspace-terminal", "sub": "user1",
			"workspace": "LIVE1", "iat": time.Now().Unix(), "exp": time.Now().Add(time.Hour).Unix()})
		token.Header["kid"] = "k"
		signed, err := token.SignedString(sam.key)
		if err != nil {
			t.Fatal(err)
		}
		return signed
	}()
	var form bytes.Buffer
	parts := multipart.NewWriter(&form)
	file, _ := parts.CreateFormFile("files", "a b.txt")
	_, _ = file.Write([]byte("hello"))
	_ = parts.Close()
	work := filepath.Join(layout.Chats(), "0", "work")
	if status, body := ask("POST", "/workspaces/LIVE1/files/upload", viewer, parts.FormDataContentType(), &form); status != http.StatusOK {
		t.Errorf("upload: %d %s", status, body)
	}
	// What the chat's agent and its programs make is also in /tmp closed to other chats.
	if info, err := os.Stat(filepath.Join(layout.Chats(), "0", ".private", "a b.txt")); err != nil {
		t.Error(err)
	} else if info.Mode().Perm()&0o077 != 0 {
		t.Errorf("an uploaded file is open to other chats: %v", info.Mode())
	}
	if err := errors.Join(os.Mkdir(filepath.Join(work, "ünï dir"), 0o755), os.Symlink("/etc/hosts", filepath.Join(work, "elsewhere")),
		os.WriteFile(filepath.Join(work, "ünï dir", "deep.txt"), []byte("deep"), 0o644), os.WriteFile(filepath.Join(work, "top.txt"), []byte("top"), 0o644)); err != nil {
		t.Fatal(err)
	}
	for _, check := range []struct {
		path, file string
		status     int
		want       string
	}{
		{"list", ".", 200, `"name":"top.txt","type":"file","size":3`},
		{"list", ".", 200, `"name":"ünï dir","type":"dir"`},
		{"list", "ünï dir", 200, `"name":"deep.txt"`},
		{"list&confine=workdir", "ünï dir", 200, `"name":"deep.txt"`},
		{"find", "", 200, `ünï dir/deep.txt`},
		{"raw", "ünï dir/deep.txt", 200, "deep"},
		{"raw&confine=workdir", "top.txt", 200, "top"},
		{"raw&confine=workdir", "elsewhere", 404, ""},
		{"raw", "missing", 404, ""},
		{"download", "top.txt", 200, "top"},
		{"download&confine=workdir", "elsewhere", 404, ""},
	} {
		endpoint, extra, _ := strings.Cut(check.path, "&")
		status, body := ask("GET", "/workspaces/LIVE1/files/"+endpoint+"?"+extra+"&path="+url.QueryEscape(check.file), viewer, "", nil)
		if status != check.status || !strings.Contains(body, check.want) {
			t.Errorf("%s %q: %d %s", check.path, check.file, status, body)
		}
	}

	// An update replaces the service, and the workspace goes on.
	slotProcess := func() string {
		found, _ := output(ctx, "/usr/bin/pgrep", "-U", strconv.Itoa(firstUserID), "-f", layout.Binary())
		return found
	}
	before := slotProcess()
	// The update also renews the definition that an earlier version left.
	current := launchdService{}.Definition(layout)
	if err := os.WriteFile(launchdService{}.Path(), []byte(strings.Replace(current, "Interactive", "Standard", 1)), 0o644); err != nil {
		t.Fatal(err)
	}
	answer(newVersion, week)
	within(t, 2*renewInterval, "the new version reports", func() bool {
		calls := sam.calls("/api/nodes/NODE1/heartbeat")
		return len(calls) > 0 && strings.Contains(calls[len(calls)-1].body, newVersion)
	})
	oneOfEach("updated")
	if after := slotProcess(); before == "" || after != before {
		t.Errorf("the update replaced the workspace's process %q by %q", before, after)
	}
	if got, _ := os.ReadFile(launchdService{}.Path()); string(got) != current {
		t.Errorf("the update left the definition as it was:\n%s", got)
	}
	answers := func() bool {
		status, _ := ask("GET", "/workspaces/LIVE1/files/raw?path=top.txt", viewer, "", nil)
		return status == http.StatusOK
	}
	if !settles(answers) {
		t.Error("the workspace does not answer after the update")
	}
	// The service starts again by itself, and asks SAM at once.
	crash := func() {
		t.Helper()
		if err := command(ctx, "/usr/bin/pkill", "-KILL", "-f", helpers["service"]); err != nil {
			t.Fatal(err)
		}
		pause(ctx, 3*time.Second)
	}
	crash()
	oneOfEach("after a crash")
	if after := slotProcess(); after != before || !settles(answers) {
		t.Errorf("the crash replaced the workspace's process %q by %q", before, after)
	}

	inChat := func(script string) (string, error) {
		env, err := os.ReadFile(layout.SlotEnv(workspace))
		if err != nil {
			t.Fatal(err)
		}
		return runAsService(ctx, t, script, work, strings.Split(strings.TrimSpace(string(env)), "\n"))
	}
	if path := os.Getenv("SAM_IOS_SCRIPT"); path != "" {
		script, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		out, err := inChat(string(script))
		t.Logf("%s\nan iPhone app: %v", out, err)
		if err != nil || !strings.Contains(out, "STEP screenshot | exit 0") {
			t.Fail()
		}
	}
	// A folder that someone on this Mac opened to everybody.
	open := "/Users/Shared/sam-test-open"
	if err := errors.Join(os.MkdirAll(open, 0o777), os.Chmod(open, 0o777), os.WriteFile(filepath.Join(open, "theirs"), nil, 0o644)); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = removeLocked(context.Background(), open) })
	// It leaves something everywhere it can, and locks it. macOS lets no service add cron jobs, or delete
	// the folders of a user's settings and pictures.
	if got, err := inChat("for d in " + strings.Join(append(slices.Clone(sharedFolders[:4]), "/private/var/db/mds", "/private/var/db/PanicReporter", open, "$TMPDIR", "$(getconf DARWIN_USER_TEMP_DIR)", "$(getconf DARWIN_USER_CACHE_DIR)"), " ") + "; do" +
		" mkdir $d/sam-left && echo secret > $d/sam-left/x && chflags uchg $d/sam-left/x; mkdir -p $d/sam-locked/in && echo secret | tee $d/sam-locked/x > $d/sam-locked/in/x && chflags -R uchg $d/sam-locked; echo secret > $d/sam-left.txt; done 2>&1" +
		"; mkdir -p ~/Pictures && echo secret > ~/Pictures/x" +
		"; for d in ~/Library/ContainerManager ~/Library/Containers/* ~/Library/Containers/*/Data ~/Library/Group\\ Containers/*; do echo secret > \"$d/x\"; done 2>/dev/null" +
		"; mkdir -p ~/Library/Keychains; k=$HOME/Library/Keychains/left.keychain; security create-keychain -p x $k && security add-generic-password -a a -s secret -w secret $k" +
		"; echo '* * * * * true' | crontab - 2>/dev/null && echo has cron; crontab -l 2>/dev/null; true"); got != "" || err != nil {
		t.Errorf("leaving things everywhere: %q %v", got, err)
	}
	if err := command(ctx, "/usr/bin/chflags", "uchg", open); err != nil {
		t.Fatal(err)
	}
	if _, err := inChat("mkdir -p ~/Library/Preferences ~/Library/Caches/big && echo secret | tee ~/Library/Preferences/x ~/Library/Caches/big/x > ~/mine" +
		" && touch locked && chflags uchg locked && chmod 755 ~/.. && (nohup sleep 9999 >/dev/null 2>&1 &)"); err != nil {
		t.Fatal(err)
	}
	sleep()
	if left := slotProcess(); left != "" {
		t.Errorf("a sleeping chat still runs %q", left)
	}
	start("LIVE2", "LIVE1")
	if got, err := inChat("cat ~/mine top.txt; echo $WORKSPACE_FILES_KEPT"); err != nil || got != "secret\ntoptrue" {
		t.Errorf("the woken chat has %q (%v)", got, err)
	}
	sleep()
	crash()
	within(t, 2*heartbeatInterval, "the size of the kept files is reported", func() bool {
		calls := sam.calls("/api/nodes/NODE1/heartbeat")
		return len(calls) > 0 && strings.Contains(calls[len(calls)-1].body, `"keptChats":1`) && !strings.Contains(calls[len(calls)-1].body, `"keptBytes":0`)
	})
	// The disk is too full, and stays so: caches go first, and then the chat.
	asleep := time.Now()
	answer(newVersion, keptRules{Days: 7, DiskPercent: 0.01})
	crash()
	within(t, time.Minute, "the chat is gone", func() bool { return !exists(layout.SlotDir("LIVE2")) })
	logs, _ := os.ReadFile(layout.machineLog())
	if caches, chat := strings.Index(string(logs), "caches of a sleeping chat deleted"), strings.Index(string(logs), "kept files deleted"); caches < 0 || chat < caches {
		t.Errorf("caches were deleted at %d, the chat at %d", caches, chat)
	}
	// Its user has nothing left that the next chat with that number could read, on the whole Mac.
	// find also ends with an error, because macOS keeps it out of some folders. macOS itself has
	// statistics and a lock of every user, and moves the content of /tmp to dirs_cleaner when it starts.
	// The containers of Apple's developer tools are closed to the chat and to the service. See vacate.
	// Spotlight may start as the user at any time, and macOS then makes a new, empty keychain.
	left, _ := exec.CommandContext(ctx, "/usr/bin/find", "-x", "/System/Volumes/Data", "-uid", strconv.Itoa(firstUserID), "!", "-type", "d").Output()
	for path := range strings.Lines(string(left)) {
		rest, _ := strings.CutPrefix(path, "/System/Volumes/Data")
		library := filepath.Join(layout.Chats(), "0", "home", "Library")
		if info, err := os.Lstat(strings.TrimSpace(path)); err == nil && strings.HasPrefix(rest, library+"/Keychains/") &&
			time.Unix(info.Sys().(*syscall.Stat_t).Birthtimespec.Unix()).After(asleep) {
			continue
		}
		if !slices.ContainsFunc([]string{"/private/var/folders/", "/private/var/protected/sfanalytics/", "/private/var/db/mds/messages/", "/private/var/dirs_cleaner/",
			library + "/ContainerManager/", library + "/Containers/", library + "/Group Containers/"}, func(of string) bool { return strings.HasPrefix(rest, of) }) {
			t.Errorf("left of the user: %s", path)
		}
	}
	if len(left) == 0 {
		t.Error("the search for files of the user finds nothing, not even what macOS keeps")
	}
	if locks, err := output(ctx, "/usr/bin/stat", "-f", "%Sf", open); !exists(filepath.Join(open, "theirs")) || locks != "uchg" {
		t.Errorf("someone else's folder has the locks %q (%v) and its file: %v", locks, err, exists(filepath.Join(open, "theirs")))
	}
	if left, err := output(ctx, "/usr/bin/grep", "-rl", "secret", filepath.Dir(work)); left != "" {
		t.Errorf("left of the chat: %s (%v)", left, err)
	}
	answer(newVersion, week)
	start("LIVE3", "")
	if got, _ := inChat("grep -rl secret $(getconf DARWIN_USER_DIR) ~/Library ~/Pictures 2>/dev/null; security find-generic-password -s secret 2>/dev/null; launchctl print user/$(id -u) | grep -c sam"); got != "0" {
		t.Errorf("the next chat with that number can read %q", got)
	}
	if got, err := inChat("id -u; ls -A; ls ~/mine ~/Library/Caches/big 2>/dev/null; stat -f %Lp ../"); got != strconv.Itoa(firstUserID)+"\n700" {
		t.Errorf("the next chat with that number finds %q (%v)", got, err)
	}

	if err := uninstall(); err != nil {
		t.Fatal(err)
	}
	for what := range helpers {
		if left := running(what); len(left) > 0 {
			t.Errorf("uninstalled: the %s still runs (%s)", what, left)
		}
	}
	for _, path := range []string{layout.Root, service.Path()} {
		if exists(path) {
			t.Errorf("uninstalled: %s is left", path)
		}
	}
	names, err := output(ctx, "/usr/bin/dscl", ".", "-list", "/Users")
	if err != nil || strings.Contains(names, accountPrefix) || slotProcess() != "" {
		t.Errorf("uninstalled: users or processes are left (%v)", err)
	}
	for _, anchor := range []string{filterAnchor, samToolsAnchor()} {
		if rules, err := output(ctx, "/sbin/pfctl", "-a", anchor, "-s", "rules"); err != nil || rules != "" {
			t.Errorf("uninstalled: packet filter rules are left in %s: %q %v", anchor, rules, err)
		}
	}
}

// runAsService runs a script as the first chat's user, with the rights macOS gives to what a service
// starts. What this test starts has those of the shell over SSH, which may do more.
func runAsService(ctx context.Context, t *testing.T, script, dir string, env []string) (string, error) {
	const label = launchdName + ".test"
	escape := func(value string) string {
		var out strings.Builder
		if err := xml.EscapeText(&out, []byte(value)); err != nil {
			t.Fatal(err)
		}
		return "<string>" + out.String() + "</string>"
	}
	var files [3]string
	for i := range files {
		file, err := os.CreateTemp("/private/var/tmp", "sam-test-")
		if err != nil {
			t.Fatal(err)
		}
		defer os.Remove(file.Name())
		if err := errors.Join(file.Chmod(0o666), file.Close()); err != nil {
			t.Fatal(err)
		}
		files[i] = file.Name()
	}
	if err := os.WriteFile(files[2], []byte(script), 0o644); err != nil {
		t.Fatal(err)
	}
	var environment strings.Builder
	for _, entry := range env {
		key, value, _ := strings.Cut(entry, "=")
		environment.WriteString("<key>" + key + "</key>" + escape(value))
	}
	definition := `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>Label</key>` + escape(label) +
		`<key>ProgramArguments</key><array><string>/bin/bash</string><string>-c</string>` +
		escape(`/bin/bash "$0"; printf '\nexit %s' $?`) + escape(files[2]) + `</array>` +
		`<key>UserName</key>` + escape(accountName(0)) + `<key>GroupName</key>` + escape(accountName(0)) +
		`<key>WorkingDirectory</key>` + escape(dir) + `<key>EnvironmentVariables</key><dict>` + environment.String() + `</dict>` +
		`<key>StandardOutPath</key>` + escape(files[0]) + `<key>StandardErrorPath</key>` + escape(files[1]) +
		`<key>RunAtLoad</key><true/><key>AbandonProcessGroup</key><true/><key>ProcessType</key><string>Interactive</string></dict></plist>`
	path := "/Library/LaunchDaemons/" + label + ".plist"
	if err := os.WriteFile(path, []byte(definition), 0o644); err != nil {
		t.Fatal(err)
	}
	defer os.Remove(path)
	if err := command(ctx, "/bin/launchctl", "bootstrap", "system", path); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = command(context.WithoutCancel(ctx), "/bin/launchctl", "bootout", "system/"+label) }()
	for ctx.Err() == nil {
		out, err := os.ReadFile(files[0])
		if err != nil {
			t.Fatal(err)
		}
		if text, code, ended := strings.Cut(string(out), "\nexit "); ended && code != "" {
			said, _ := os.ReadFile(files[1])
			_, _ = os.Stderr.Write(said)
			if code != "0" {
				err = errors.New("exit " + code)
			}
			return strings.TrimSpace(text), err
		}
		time.Sleep(100 * time.Millisecond)
	}
	return "", ctx.Err()
}

// settles waits a moment for what is about to be true.
func settles(ok func() bool) bool {
	for range 50 {
		if ok() {
			return true
		}
		time.Sleep(100 * time.Millisecond)
	}
	return false
}
