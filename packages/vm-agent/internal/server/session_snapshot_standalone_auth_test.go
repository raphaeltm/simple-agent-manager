package server

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/cgi"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/config"
)

// Snapshot work is owned by the vm-agent, whose launch environment has
// WORKSPACE_ID, rather than the scoped ACP shell's SAM_WORKSPACE_ID. The actual
// capture and restore must scope every private Git operation themselves.
func TestStandaloneSnapshotPrivateGitUsesLaunchWorkspaceIdentity(t *testing.T) {
	for _, inheritedScope := range []string{"missing", "other-workspace"} {
		t.Run(inheritedScope, func(t *testing.T) { standaloneSnapshotPrivateGitIdentity(t, inheritedScope) })
	}
}

func standaloneSnapshotPrivateGitIdentity(t *testing.T, inheritedScope string) {
	const freshToken = "snapshot-private-git-token"
	// The exchange digest is shared on the host, so parallel test/race
	// processes must not install bearers for the same fixture workspace.
	workspaceID := "snapshot-owned-" + randomEventID()
	exchange := newStandaloneCredentialExchange(t, workspaceID, http.StatusOK, freshToken)
	repo, remote, _ := initSnapshotRemoteRepoWithHistory(t, 4096)
	runGit(t, remote, "config", "uploadpack.allowFilter", "true")
	// Another checkout advances main. Capture must authenticate both its live
	// advertisement probe and the filtered ancestry refresh of this absent tip.
	peer := cloneSnapshotRemote(t, remote)
	runGit(t, peer, "config", "user.name", "Snapshot fixture")
	runGit(t, peer, "config", "user.email", "snapshot@localhost")
	mustWriteSnapshotFile(t, peer, "remote-advance.txt", "published after source clone")
	runGit(t, peer, "add", "remote-advance.txt")
	runGit(t, peer, "commit", "-m", "advance remote for private snapshot")
	runGit(t, peer, "push", "origin", "main")
	newTip := gitOutput(t, peer, "rev-parse", "HEAD")
	if _, err := runStandaloneGitCommand(context.Background(), repo, nil, "cat-file", "-e", newTip); err == nil {
		t.Fatal("source already has advanced default")
	}
	wantHead := writeLocalTaskWork(t, repo, "sam/private-snapshot")

	var authenticatedPosts atomic.Int32
	backend := &cgi.Handler{Path: standaloneGitBinaryPath, Args: []string{"http-backend"}, Env: []string{"GIT_PROJECT_ROOT=" + filepath.Dir(remote), "GIT_HTTP_EXPORT_ALL=1"}}
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		servePrivateSnapshotGit(freshToken, &authenticatedPosts, backend, w, r)
	}))
	defer proxy.Close()
	// Keep the Git credential host github.com while transporting exclusively
	// through the local authenticated proxy; no external Git endpoint is used.
	privateURL := "http://github.com/" + filepath.Base(remote)
	runGit(t, repo, "remote", "set-url", "origin", privateURL)
	gitConfig := filepath.Join(t.TempDir(), "gitconfig")
	runGit(t, repo, "config", "--file", gitConfig, "--add", "credential.helper", "")
	runGit(t, repo, "config", "--file", gitConfig, "--add", "credential.helper", exchange.helperPath)
	runGit(t, repo, "config", "--file", gitConfig, "credential.useHttpPath", "true")
	runGit(t, repo, "config", "--file", gitConfig, "http.proxy", proxy.URL)
	runGit(t, repo, "config", "--file", gitConfig, "gc.auto", "0")
	runGit(t, repo, "config", "--file", gitConfig, "maintenance.auto", "false")
	t.Setenv("GIT_CONFIG_COUNT", "0")
	t.Setenv("GIT_CONFIG_PARAMETERS", "")
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
	t.Setenv("GIT_CONFIG_GLOBAL", gitConfig)
	t.Setenv("GIT_TERMINAL_PROMPT", "0")
	t.Setenv("SAM_GIT_CREDENTIAL_ENDPOINT", exchange.endpoint)
	t.Setenv("WORKSPACE_ID", exchange.workspaceID)
	t.Setenv("SAM_WORKSPACE_ID", inheritedScope)
	if inheritedScope == "missing" {
		if err := os.Unsetenv("SAM_WORKSPACE_ID"); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("GH_TOKEN", "stale-snapshot-token")
	t.Setenv("GITHUB_TOKEN", "stale-other-snapshot-token")
	home := t.TempDir()
	if err := os.MkdirAll(filepath.Join(home, ".codex", "sessions"), 0o700); err != nil {
		t.Fatal(err)
	}
	mustWriteSnapshotFile(t, home, ".codex/sessions/snapshot.jsonl", "agent state\n")
	t.Setenv("HOME", home)
	t.Setenv("CODEX_HOME", "")
	t.Setenv("CLAUDE_CONFIG_DIR", "")
	t.Setenv("XDG_DATA_HOME", "")

	var mu sync.Mutex
	var completion snapshotManifest
	var wip []byte
	controlPlane := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		servePrivateSnapshotCapture(t, &mu, &completion, &wip, w, r)
	}))
	defer controlPlane.Close()
	server := &Server{config: &config.Config{Role: config.RoleStandalone, WorkspaceID: exchange.workspaceID, ControlPlaneURL: controlPlane.URL}}
	result, err := server.hibernateSessionSnapshot(context.Background(), &sessionSnapshotHandlerInput{
		workspaceID: exchange.workspaceID, sessionID: "agent-private", chatSessionID: "chat-private", runtimeName: "cf-container",
		runtime: &WorkspaceRuntime{ID: exchange.workspaceID, WorkspaceDir: repo}, callbackToken: "snapshot-callback-token", agentType: "openai-codex", acpSessionID: "acp-private",
	})
	if err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	manifest := completion
	bundle := append([]byte(nil), wip...)
	mu.Unlock()
	if result["status"] != "available" || manifest.Status != "available" || manifest.Degradation != "none" || len(bundle) == 0 {
		t.Fatalf("private snapshot degraded: result=%v skipped=%v", result, manifest.Skipped)
	}
	assertSnapshotProcessWorkspace(t, inheritedScope, "capture")
	if authenticatedPosts.Load() == 0 {
		t.Fatal("capture never refreshed the missing remote ancestry")
	}
	if exchange.mintCalls.Load() < 2 {
		t.Fatal("capture did not authenticate both remote operations")
	}
	assertSnapshotCredentialWorkspace(t, exchange.lastRequestQuery().Get("workspaceId"), exchange.workspaceID, "capture")
	bundlePath := filepath.Join(t.TempDir(), "wip.bundle")
	if err := os.WriteFile(bundlePath, bundle, 0o600); err != nil {
		t.Fatal(err)
	}
	restored := filepath.Join(t.TempDir(), "restored")
	runGit(t, filepath.Dir(restored), "init", "-b", "fresh", restored)
	runGit(t, restored, "remote", "add", "origin", privateURL)
	beforeRestore := exchange.mintCalls.Load()
	bundleServer := serveSnapshotBundle(t, bundlePath)
	defer bundleServer.Close()
	state := snapshotGitState{BaseCommit: manifest.BaseCommit, Git: manifest.Git}
	if err := server.downloadAndRestoreWIPWithGitState(context.Background(), bundleServer.URL, "snapshot-token", time.Second, restored, state); err != nil {
		t.Fatal(err)
	}
	assertRestoredLocalTaskWork(t, restored, wantHead, "sam/private-snapshot")
	assertSnapshotProcessWorkspace(t, inheritedScope, "restore")

	if exchange.mintCalls.Load() <= beforeRestore {
		t.Fatal("restore did not authenticate its missing prerequisite fetch")
	}
	assertSnapshotCredentialWorkspace(t, exchange.lastRequestQuery().Get("workspaceId"), exchange.workspaceID, "restore")
}

func assertSnapshotProcessWorkspace(t *testing.T, inherited, phase string) {
	t.Helper()
	scope, present := os.LookupEnv("SAM_WORKSPACE_ID")
	if (inherited == "missing" && present) || (inherited != "missing" && scope != inherited) {
		t.Fatalf("%s changed process-wide workspace identity", phase)
	}
}

func assertSnapshotCredentialWorkspace(t *testing.T, got, want, phase string) {
	t.Helper()
	if got != want {
		t.Fatalf("%s credential scope=%q, want %q", phase, got, want)
	}
}

func servePrivateSnapshotGit(freshToken string, authenticatedPosts *atomic.Int32, backend *cgi.Handler, w http.ResponseWriter, r *http.Request) {
	user, password, ok := r.BasicAuth()
	if !ok || user != "x-access-token" || password != freshToken {
		w.Header().Set("WWW-Authenticate", `Basic realm="snapshot-git"`)
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	if r.Method == http.MethodPost {
		authenticatedPosts.Add(1)
	}
	backend.ServeHTTP(w, r)
}

func servePrivateSnapshotCapture(t *testing.T, mu *sync.Mutex, completion *snapshotManifest, wip *[]byte, w http.ResponseWriter, r *http.Request) {
	body, err := io.ReadAll(r.Body)
	if err != nil {
		t.Error(err)
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	mu.Lock()
	defer mu.Unlock()
	switch {
	case strings.HasSuffix(r.URL.Path, "/session-snapshot/prepare"):
		_, _ = fmt.Fprint(w, `{"generation":"private-generation","config":{"totalBudgetBytes":1048576,"entryThresholdBytes":1048576,"transferIdleTimeoutMs":30000,"jsonBodyMaxBytes":262144},"upload":{"home":"/upload/home","wip":"/upload/wip"}}`)
	case r.URL.Path == "/upload/wip":
		*wip = append([]byte(nil), body...)
		w.WriteHeader(http.StatusNoContent)
	case strings.HasSuffix(r.URL.Path, "/session-snapshot/complete"):
		var payload struct {
			Manifest snapshotManifest `json:"manifest"`
		}
		if err := json.Unmarshal(body, &payload); err != nil {
			t.Error(err)
		}
		*completion = payload.Manifest
		_, _ = fmt.Fprint(w, `{"status":"available","degradation":"none"}`)
	default:
		w.WriteHeader(http.StatusNoContent)
	}
}
