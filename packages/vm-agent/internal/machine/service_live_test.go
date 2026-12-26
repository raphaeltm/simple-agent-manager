//go:build integration && darwin

package machine

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"mime/multipart"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

// TestServiceOnARealMac installs SAM's service with the command a person runs, gives it a workspace,
// updates it, and uninstalls it. It needs a Mac without SAM, and two builds of the agent whose
// versions differ:
//
//	sudo SAM_AGENT_BINARY=$PWD/one SAM_AGENT_NEXT=$PWD/two ./mac.test -test.run ServiceOnARealMac -test.v
func TestServiceOnARealMac(t *testing.T) {
	layout, service := Layout{Root: DefaultRoot}, launchdService{}
	if os.Geteuid() != 0 || exists(layout.Root) || exists(service.Path()) {
		t.Fatal("run this as root, on a Mac without SAM")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Minute)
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
	answer := func(release string) {
		sam.mu.Lock()
		defer sam.mu.Unlock()
		sam.answers = map[string]any{
			"/api/machines/enroll": Identity{NodeID: "NODE1", UserID: "user1", Name: "test Mac", RuntimeIncarnationID: "inc1",
				CallbackToken: testNodeToken, MachineKey: "key", ControlPlaneURL: sam.URL,
				Tunnel: Tunnel{Port: port, ConnectorToken: "none"}, Cloudflared: cloudflared},
			"/api/machines/NODE1/token": map[string]any{"callbackToken": testNodeToken, "agentRelease": release, "cloudflared": cloudflared},
		}
	}
	answer(oldVersion)

	helpers := map[string]string{"service": "^" + layout.Binary() + " machine run", "connector": layout.Cloudflared(), "caffeinate": "/usr/bin/caffeinate -s"}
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

	ask := func(method, path, token, contentType string, body io.Reader) (int, string) {
		t.Helper()
		req, err := http.NewRequestWithContext(ctx, method, "http://127.0.0.1:"+strconv.Itoa(port)+path, body)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("X-SAM-Node-Id", "NODE1")
		req.Header.Set("X-SAM-Workspace-Id", "LIVE1")
		req.Header.Set("Content-Type", contentType)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			return 0, err.Error()
		}
		defer resp.Body.Close()
		content, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, string(content)
	}
	management := func() string { return sam.management(t, "NODE1", "LIVE1", "user1") }
	create, _ := json.Marshal(map[string]any{"workspaceId": "LIVE1", "projectId": "P", "callbackToken": "cb"})
	if status, body := ask("POST", "/workspaces", management(), "application/json", bytes.NewReader(create)); status != http.StatusAccepted {
		t.Fatalf("create: %d %s", status, body)
	}
	within(t, preparedTimeout, "the workspace is ready", func() bool { return len(sam.calls("/api/workspaces/LIVE1/ready")) > 0 })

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
	if err := errors.Join(os.Mkdir(filepath.Join(work, "ünï dir"), 0o755), os.Symlink("/etc/hosts", filepath.Join(work, "out")),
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
		{"raw&confine=workdir", "out", 404, ""},
		{"raw", "missing", 404, ""},
		{"download", "top.txt", 200, "top"},
		{"download&confine=workdir", "out", 404, ""},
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
	answer(newVersion)
	within(t, 2*renewInterval, "the new version reports", func() bool {
		calls := sam.calls("/api/nodes/NODE1/heartbeat")
		return len(calls) > 0 && strings.Contains(calls[len(calls)-1].body, newVersion)
	})
	oneOfEach("updated")
	if after := slotProcess(); before == "" || after != before {
		t.Errorf("the update replaced the workspace's process %q by %q", before, after)
	}
	if !settles(func() bool {
		status, _ := ask("GET", "/workspaces/LIVE1/files/raw?path=top.txt", viewer, "", nil)
		return status == http.StatusOK
	}) {
		t.Error("the workspace does not answer after the update")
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
	if rules, err := output(ctx, "/sbin/pfctl", "-a", filterAnchor, "-s", "rules"); err != nil || rules != "" {
		t.Errorf("uninstalled: packet filter rules are left: %q %v", rules, err)
	}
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
