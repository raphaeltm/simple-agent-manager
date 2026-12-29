package bootstrap

import (
	"bytes"
	"context"
	"crypto/rand"
	"io"
	"net"
	"net/http"
	"net/http/cgi"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/config"
)

// Cloudflare Artifacts tokens contain "?" and "=", which break both URLs and
// `git -c name=value` when they are not handled as opaque text.
const filteredCloneToken = "art_v1_canary?expires=1893456000"

// privateGitServer is a real HTTPS git remote that rejects every request
// without the token. It answers for every host name, through a proxy that only git uses.
// failFetch makes the nth upload-pack fetch fail.
type privateGitServer struct {
	repo      string
	bare      string
	filter    string
	host      string
	provider  string
	user      string
	fetches   atomic.Int32
	failFetch atomic.Int32
	workspace atomic.Value
	// pause, when set, makes the file download stop halfway until resume is closed. The channels are
	// made with the server, before it can take a request, so a test only flips pause.
	pause   atomic.Bool
	resume  chan struct{}
	resumed chan struct{}
}

func newPrivateGitServer(t *testing.T, allowFilter bool) *privateGitServer {
	t.Helper()
	t.Setenv("GIT_CONFIG_GLOBAL", os.DevNull)
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
	t.Setenv("GIT_TERMINAL_PROMPT", "0")
	t.Setenv("GIT_SSL_NO_VERIFY", "true")

	root := t.TempDir()
	seed := filepath.Join(root, "seed")
	runCheckoutBranchGit(t, root, "init", "--initial-branch=main", seed)
	runCheckoutBranchGit(t, seed, "config", "user.name", "SAM Test")
	runCheckoutBranchGit(t, seed, "config", "user.email", "sam@example.invalid")
	commit := func(name, body string) {
		if err := os.WriteFile(filepath.Join(seed, name), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
		runCheckoutBranchGit(t, seed, "add", name)
		runCheckoutBranchGit(t, seed, "commit", "-m", name)
	}
	commit("app.txt", "old version, only in history")
	commit("app.txt", "current version")
	large := make([]byte, 4<<20)
	_, _ = rand.Read(large)
	commit("large.bin", string(large))
	runCheckoutBranchGit(t, seed, "checkout", "-b", "sam/existing")
	commit("existing.txt", "only on the existing branch")
	runCheckoutBranchGit(t, seed, "checkout", "main")
	bare := filepath.Join(root, "group", "repo.git")
	runCheckoutBranchGit(t, root, "clone", "--bare", seed, bare)
	if allowFilter {
		runCheckoutBranchGit(t, bare, "config", "uploadpack.allowFilter", "true")
		runCheckoutBranchGit(t, bare, "config", "uploadpack.allowAnySHA1InWant", "true")
	}

	remote := &privateGitServer{bare: bare, filter: config.DefaultStandaloneCloneFilter, resume: make(chan struct{}), resumed: make(chan struct{})}
	remote.answerFor("gitlab.com", "gitlab", "oauth2")
	backend := &cgi.Handler{Path: gitBinaryPath, Args: []string{"http-backend"}, Env: []string{"GIT_PROJECT_ROOT=" + root, "GIT_HTTP_EXPORT_ALL=1"}}
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if user, password, ok := r.BasicAuth(); !ok || user != remote.user || password != filteredCloneToken {
			w.Header().Set("WWW-Authenticate", `Basic realm="private"`)
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		// A clone that is interrupted here leaves this file behind.
		if workspace, ok := remote.workspace.Load().(string); ok {
			stored, _ := os.ReadFile(filepath.Join(workspace, ".git", "config"))
			if strings.Contains(string(stored), "canary") {
				t.Error("clone credentials were on disk while the clone was running")
			}
		}
		body, _ := io.ReadAll(r.Body)
		r.Body = io.NopCloser(bytes.NewReader(body))
		if bytes.Contains(body, []byte("command=fetch")) && remote.fetches.Add(1) == remote.failFetch.Load() {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		if remote.pause.Load() && remote.fetches.Load() == 2 && bytes.Contains(body, []byte("command=fetch")) {
			whole := httptest.NewRecorder()
			backend.ServeHTTP(whole, r)
			for name, values := range whole.Header() {
				w.Header()[name] = values
			}
			half := whole.Body.Len() / 2
			_, _ = w.Write(whole.Body.Next(half))
			w.(http.Flusher).Flush()
			<-remote.resume
			_, _ = io.Copy(w, whole.Body)
			close(remote.resumed)
			return
		}
		backend.ServeHTTP(w, r)
	}))
	t.Cleanup(server.Close)
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		upstream, err := net.Dial("tcp", server.Listener.Addr().String())
		if err != nil {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		client, buffered, err := w.(http.Hijacker).Hijack()
		if err != nil {
			_ = upstream.Close()
			return
		}
		_, _ = client.Write([]byte("HTTP/1.1 200 OK\r\n\r\n"))
		go func() {
			_, _ = io.Copy(upstream, buffered)
			_ = upstream.Close()
		}()
		_, _ = io.Copy(client, upstream)
		_ = client.Close()
	}))
	t.Cleanup(proxy.Close)
	for _, name := range []string{"https_proxy", "HTTPS_PROXY"} {
		t.Setenv(name, proxy.URL)
	}
	for _, name := range []string{"no_proxy", "NO_PROXY"} {
		t.Setenv(name, "")
	}
	return remote
}

func (remote *privateGitServer) answerFor(host, provider, user string) {
	remote.host, remote.provider, remote.user = host, provider, user
	remote.repo = "https://" + host + "/group/repo.git"
}

// clone runs the real VM bootstrap step, with the shipped default filter unless a test changes it.
func (remote *privateGitServer) clone(t *testing.T, workspace, base, branch string) error {
	t.Helper()
	return remote.cloneWithin(context.Background(), workspace, base, branch)
}

func (remote *privateGitServer) cloneWithin(ctx context.Context, workspace, base, branch string) error {
	remote.workspace.Store(workspace)
	return ensureRepositoryReady(ctx, &config.Config{
		Repository: remote.repo, CloneURL: remote.repo, RepoProvider: remote.provider, RepositoryHost: remote.host,
		BaseBranch: base, Branch: branch, WorkspaceDir: workspace,
		StandaloneCloneFilter: remote.filter,
	}, &bootstrapState{GitHubToken: filteredCloneToken}, "")
}

// missingObjects lists history objects the clone left on the remote.
func missingObjects(t *testing.T, workspace string) int {
	t.Helper()
	return strings.Count("\n"+runCheckoutBranchGit(t, workspace, "rev-list", "--objects", "--all", "--missing=print"), "\n?")
}

func TestVMCloneOfPrivateRepositoryIsFilteredOnEveryBranchKind(t *testing.T) {
	for _, tc := range []struct {
		name, base, branch string
		wantFile, upstream string
	}{
		{name: "default branch", base: "main", branch: "main", wantFile: "app.txt", upstream: "origin/main"},
		{name: "new output branch", base: "main", branch: "sam/new", wantFile: "app.txt"},
		{name: "existing output branch", base: "main", branch: "sam/existing", wantFile: "existing.txt", upstream: "origin/sam/existing"},
		{name: "existing branch as base", base: "sam/existing", branch: "sam/existing", wantFile: "existing.txt", upstream: "origin/sam/existing"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			remote := newPrivateGitServer(t, true)
			workspace := filepath.Join(t.TempDir(), "workspace")
			if err := remote.clone(t, workspace, tc.base, tc.branch); err != nil {
				t.Fatal(err)
			}
			if got := runCheckoutBranchGit(t, workspace, "branch", "--show-current"); got != tc.branch {
				t.Fatalf("branch = %q, want %q", got, tc.branch)
			}
			if _, err := os.Stat(filepath.Join(workspace, tc.wantFile)); err != nil {
				t.Fatalf("checked-out file: %v", err)
			}
			if status := runCheckoutBranchGit(t, workspace, "status", "--porcelain"); status != "" {
				t.Fatalf("fresh clone is dirty: %q", status)
			}
			upstream, _ := exec.Command("git", "-C", workspace, "rev-parse", "--abbrev-ref", "@{upstream}").Output()
			if got := strings.TrimSpace(string(upstream)); got != tc.upstream {
				t.Fatalf("upstream = %q, want %q", got, tc.upstream)
			}
			if missingObjects(t, workspace) == 0 {
				t.Fatal("clone downloaded historical file contents")
			}
			// Session snapshots depend on both of these.
			if got := runCheckoutBranchGit(t, workspace, "rev-parse", "--abbrev-ref", "origin/HEAD"); got != "origin/main" {
				t.Fatalf("origin/HEAD = %q", got)
			}
			if got := runCheckoutBranchGit(t, workspace, "remote", "get-url", "origin"); got != remote.repo {
				t.Fatalf("origin = %q, want it without credentials", got)
			}
			stored, err := os.ReadFile(filepath.Join(workspace, ".git", "config"))
			if err != nil || strings.Contains(string(stored), "canary") {
				t.Fatalf("clone credentials persisted in .git/config (read error %v)", err)
			}
		})
	}
}

// Every host here honours the filter. Artifacts is slower with it, and the others were not measured.
func TestVMCloneIsFilteredOnlyWhereThatIsFaster(t *testing.T) {
	for _, tc := range []struct {
		name, host, provider, user string
		filtered                   bool
	}{
		{name: "GitHub", host: "github.com", provider: "github", user: "x-access-token", filtered: true},
		{name: "GitLab", host: "gitlab.com", provider: "gitlab", user: "oauth2", filtered: true},
		{name: "Cloudflare Artifacts", host: "account.artifacts.cloudflare.net", provider: "artifacts", user: "x"},
		{name: "repositories of a self-hosted SAM", host: "api.sam.example", provider: "artifacts", user: "x"},
		{name: "self-managed GitLab", host: "gitlab.example", provider: "gitlab", user: "oauth2"},
		{name: "a name that only ends like GitHub", host: "not-github.com", provider: "gitlab", user: "oauth2"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			remote := newPrivateGitServer(t, true)
			remote.answerFor(tc.host, tc.provider, tc.user)
			workspace := filepath.Join(t.TempDir(), "workspace")
			if err := remote.clone(t, workspace, "main", "sam/existing"); err != nil {
				t.Fatal(err)
			}
			if got := missingObjects(t, workspace) > 0; got != tc.filtered {
				t.Fatalf("clone without old file contents = %v, want %v", got, tc.filtered)
			}
			if got, err := os.ReadFile(filepath.Join(workspace, "existing.txt")); err != nil || string(got) != "only on the existing branch" {
				t.Fatalf("checked-out file = %q, %v", got, err)
			}
		})
	}
}

func TestVMCloneFallsBackWhenRemoteIgnoresFilter(t *testing.T) {
	remote := newPrivateGitServer(t, false)
	workspace := filepath.Join(t.TempDir(), "workspace")
	if err := remote.clone(t, workspace, "main", "sam/existing"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(workspace, "existing.txt")); err != nil {
		t.Fatal(err)
	}
	if got := missingObjects(t, workspace); got != 0 {
		t.Fatalf("full clone is missing %d objects", got)
	}
}

// STANDALONE_CLONE_FILTER=off resolves to an empty filter.
func TestVMCloneIsFullWhenFilterIsOff(t *testing.T) {
	remote := newPrivateGitServer(t, true)
	remote.filter = ""
	workspace := filepath.Join(t.TempDir(), "workspace")
	if err := remote.clone(t, workspace, "main", "sam/existing"); err != nil {
		t.Fatal(err)
	}
	if got := missingObjects(t, workspace); got != 0 {
		t.Fatalf("full clone is missing %d objects", got)
	}
}

// File contents arrive after the history, so each later fetch can fail with
// .git already on disk. The next attempt must clone again, not accept it.
func TestVMCloneRetriesAfterFileDownloadFails(t *testing.T) {
	for name, failFetch := range map[string]int32{"base checkout": 2, "output branch checkout": 3} {
		t.Run(name, func(t *testing.T) {
			remote := newPrivateGitServer(t, true)
			remote.failFetch.Store(failFetch)
			workspace := filepath.Join(t.TempDir(), "workspace")
			err := remote.clone(t, workspace, "main", "sam/existing")
			if err == nil || remote.fetches.Load() != failFetch {
				t.Fatalf("error = %v after %d fetches, want failure on fetch %d", err, remote.fetches.Load(), failFetch)
			}
			if strings.Contains(err.Error(), "canary") {
				t.Fatalf("clone error leaked the credential: %v", err)
			}
			if err := remote.clone(t, workspace, "main", "sam/existing"); err != nil {
				t.Fatalf("retry: %v", err)
			}
			if got, err := os.ReadFile(filepath.Join(workspace, "existing.txt")); err != nil || string(got) != "only on the existing branch" {
				t.Fatalf("retried checkout = %q, %v", got, err)
			}
			if got := runCheckoutBranchGit(t, workspace, "branch", "--show-current"); got != "sam/existing" {
				t.Fatalf("retried branch = %q", got)
			}
		})
	}
}

// The deadline passes while the files arrive, and the host sends the rest later. No part of the first
// clone may write into the cleared directory: a new .git would make the next attempt skip the clone.
func TestVMCloneStoppedAtTheDeadlineLeavesNothingBehind(t *testing.T) {
	remote := newPrivateGitServer(t, true)
	remote.pause.Store(true)
	workspace := filepath.Join(t.TempDir(), "workspace")
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if err := remote.cloneWithin(ctx, workspace, "main", "main"); err == nil || ctx.Err() == nil || remote.fetches.Load() != 2 {
		t.Fatalf("error = %v, deadline = %v after %d fetches, want the deadline during the second", err, ctx.Err(), remote.fetches.Load())
	}
	close(remote.resume)
	<-remote.resumed
	time.Sleep(time.Second) // A process that is still running needs a moment to write what it received.
	if _, err := os.Stat(filepath.Join(workspace, ".git")); !os.IsNotExist(err) {
		t.Fatalf(".git came back after the workspace was cleared (stat error %v)", err)
	}
	if err := remote.clone(t, workspace, "main", "main"); err != nil {
		t.Fatalf("retry: %v", err)
	}
	if got, err := os.ReadFile(filepath.Join(workspace, "app.txt")); err != nil || string(got) != "current version" {
		t.Fatalf("retried checkout = %q, %v", got, err)
	}
}

// Stopping or losing the VM agent kills git with it, so nothing gets to clean up. The next agent must
// clone again: the .git on disk is not a finished clone.
func TestVMCloneStartsAgainAfterTheAgentWasKilledDuringIt(t *testing.T) {
	const repoEnv, workspaceEnv = "SAM_TEST_CLONE_REPO", "SAM_TEST_CLONE_WORKSPACE"
	if workspace := os.Getenv(workspaceEnv); workspace != "" { // the agent that is killed
		remote := &privateGitServer{filter: config.DefaultStandaloneCloneFilter}
		remote.answerFor("gitlab.com", "gitlab", "oauth2")
		remote.repo = os.Getenv(repoEnv)
		_ = remote.clone(t, workspace, "main", "main")
		return
	}
	remote := newPrivateGitServer(t, true)
	remote.pause.Store(true)
	workspace := filepath.Join(t.TempDir(), "workspace")
	agent := exec.Command(os.Args[0], "-test.run=^"+t.Name()+"$")
	agent.Env = append(os.Environ(), repoEnv+"="+remote.repo, workspaceEnv+"="+workspace)
	if err := agent.Start(); err != nil {
		t.Fatal(err)
	}
	for deadline := time.Now().Add(20 * time.Second); remote.fetches.Load() < 2; time.Sleep(20 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("the clone never got to the file contents")
		}
	}
	killWithDescendants(t, agent.Process.Pid)
	_ = agent.Wait()
	close(remote.resume)
	if _, err := os.Stat(filepath.Join(workspace, ".git")); err != nil {
		t.Fatalf("the killed clone left no .git, so this test proves nothing: %v", err)
	}

	for _, attempt := range []string{"next agent", "agent after that"} {
		if err := remote.clone(t, workspace, "main", "main"); err != nil {
			t.Fatalf("%s: %v", attempt, err)
		}
		if got, err := os.ReadFile(filepath.Join(workspace, "app.txt")); err != nil || string(got) != "current version" {
			t.Fatalf("%s: checked-out file = %q, %v", attempt, got, err)
		}
		// Work done after the clone must survive every later start.
		if _, err := os.Stat(filepath.Join(workspace, "work.txt")); attempt == "agent after that" && err != nil {
			t.Fatalf("a finished clone was cloned again: %v", err)
		}
		if err := os.WriteFile(filepath.Join(workspace, "work.txt"), nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}
}

// killWithDescendants does what systemd does to a unit: nothing in it gets to clean up.
func killWithDescendants(t *testing.T, pid int) {
	t.Helper()
	children, _ := exec.Command("pgrep", "-P", strconv.Itoa(pid)).Output()
	if err := syscall.Kill(pid, syscall.SIGKILL); err != nil {
		t.Errorf("kill %d: %v", pid, err)
	}
	for _, child := range strings.Fields(string(children)) {
		if id, err := strconv.Atoi(child); err == nil {
			killWithDescendants(t, id)
		}
	}
}

// Whether git hides URL credentials in its own messages depends on its version.
func TestRedactCloneCredentials(t *testing.T) {
	cloneURL, err := withGitToken("https://gitlab.example/group/repo.git", filteredCloneToken, &config.Config{RepoProvider: "gitlab", RepositoryHost: "gitlab.example"})
	if err != nil {
		t.Fatal(err)
	}
	got := redactCloneCredentials("fatal: unable to access '"+cloneURL+"': denied for "+filteredCloneToken, cloneURL, filteredCloneToken)
	if want := "fatal: unable to access 'https://***@gitlab.example/group/repo.git': denied for ***"; got != want {
		t.Fatalf("redacted output = %q, want %q", got, want)
	}
}
