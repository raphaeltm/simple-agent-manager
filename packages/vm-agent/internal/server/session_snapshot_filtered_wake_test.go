package server

import (
	"archive/tar"
	"context"
	"encoding/json"
	"net/http"
	"net/http/cgi"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/bootlog"
	"github.com/workspace/vm-agent/internal/bootstrap"
	"github.com/workspace/vm-agent/internal/config"
)

// serveGitHost serves the remote over HTTP with git's own server until down is set.
func serveGitHost(t *testing.T, remote string) (url string, down *atomic.Bool) {
	t.Helper()
	runGit(t, remote, "config", "uploadpack.allowFilter", "true")
	runGit(t, remote, "config", "uploadpack.allowAnySHA1InWant", "true")
	down = new(atomic.Bool)
	backend := &cgi.Handler{Path: standaloneGitBinaryPath, Args: []string{"http-backend"},
		Env: []string{"GIT_PROJECT_ROOT=" + filepath.Dir(remote), "GIT_HTTP_EXPORT_ALL=1"}}
	host := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if down.Load() {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		backend.ServeHTTP(w, r)
	}))
	t.Cleanup(host.Close)
	return host.URL + "/" + filepath.Base(remote), down
}

func trackedAndUntracked(t *testing.T, repo string) string {
	t.Helper()
	return gitOutput(t, repo, "status", "--porcelain=v1") + "\n" + gitOutput(t, repo, "ls-files", "-s") + "\n" +
		gitOutput(t, repo, "hash-object", "README.md", "local-commit.txt", "staged.txt", "untracked.txt", "unchanged.txt")
}

// The wake clones without old file contents, main has moved on, and the Git host stops answering
// before the files are put back. The restore must report the repository as missing, because that is
// what makes the control plane keep the save (keepSaveAfterFailedRestore). Once the host answers
// again, recover_saved_files' script must bring everything back into the same filtered clone.
func TestGitHostFailureDuringWakeLeavesTheSaveRecoverable(t *testing.T) {
	script, err := os.ReadFile(filepath.Join("testdata", "kept-save-unpack-v1.sh"))
	if err != nil {
		t.Fatal(err)
	}
	for _, runtime := range []string{"standalone", "container", "standalone/no branch", "container/no branch"} {
		runtime, detached := strings.CutSuffix(runtime, "/no branch")
		for _, hostFails := range []bool{true, false} {
			name := runtime + "/host stays up"
			if hostFails {
				name = runtime + "/host goes down"
			}
			if detached {
				name += "/no branch"
			}
			t.Run(name, func(t *testing.T) {
				t.Setenv("HOME", t.TempDir())
				seed, remote, _ := initSnapshotRemoteRepoWithHistory(t, 4096)
				mustWriteSnapshotFile(t, seed, "unchanged.txt", "version at capture")
				runGit(t, seed, "add", "unchanged.txt")
				runGit(t, seed, "commit", "-m", "add file")
				runGit(t, seed, "push", "origin", "main")
				origin, down := serveGitHost(t, remote)
				clone := func(dir string) {
					runGit(t, filepath.Dir(dir), "clone", "--filter="+config.DefaultStandaloneCloneFilter, "--branch", "main", origin, dir)
				}
				saved := filepath.Join(t.TempDir(), "saved")
				clone(saved)
				runGit(t, saved, "config", "user.name", "Snapshot fixture")
				runGit(t, saved, "config", "user.email", "snapshot@localhost")
				writeLocalTaskWork(t, saved, "sam/filtered-wake")
				if detached {
					runGit(t, saved, "checkout", "--detach")
				}
				state, bundle, err := captureBasisRegressionBundle(t, runtime, saved)
				if err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() { _ = os.Remove(bundle) })
				mustWriteSnapshotFile(t, seed, "unchanged.txt", "changed on main during sleep")
				mustWriteSnapshotFile(t, seed, "added.txt", "new on main during sleep")
				runGit(t, seed, "add", "added.txt")
				runGit(t, seed, "commit", "-am", "advance main during sleep")
				runGit(t, seed, "push", "origin", "main")

				workspace := t.TempDir()
				checkout := filepath.Join(workspace, "repo")
				clone(checkout)
				withoutAutoMaintenance(t, checkout)
				// Work that is in the checkout before the restore, also in the file main gained meanwhile.
				ownWork := func() string {
					return gitOutput(t, checkout, "status", "--porcelain=v1", "--untracked-files=all") + "\n" +
						gitOutput(t, checkout, "ls-files", "-s") + "\n" +
						gitOutput(t, checkout, "hash-object", "README.md", "added.txt", "unchanged.txt", "own-staged.txt", "own-untracked.txt")
				}
				var ownBefore string
				if hostFails {
					for _, name := range []string{"README.md", "added.txt", "own-staged.txt", "own-untracked.txt"} {
						mustWriteSnapshotFile(t, checkout, name, "own work in "+name)
					}
					runGit(t, checkout, "add", "README.md", "own-staged.txt")
					mustWriteSnapshotFile(t, checkout, "README.md", "own work, changed again after staging")
					ownBefore = ownWork()
				}
				down.Store(hostFails)

				var s *Server
				s, restoreRequest := newStandaloneRestoreHandlerServer(t, func(w http.ResponseWriter, r *http.Request) {
					switch {
					case strings.HasSuffix(r.URL.Path, "/session-snapshot/restore"):
						// Fences the agent's start: this test is about the files.
						s.markEvictionFinalizing("ws")
						_ = json.NewEncoder(w).Encode(map[string]any{
							"available": true, "baseCommit": state.BaseCommit,
							"manifest": map[string]any{"agentType": "claude-code", "acpSessionId": "saved", "baseCommit": state.BaseCommit, "git": state.Git},
							"download": map[string]string{"home": "/home", "wip": "/wip"},
						})
					case r.URL.Path == "/home":
						tw := tar.NewWriter(w)
						writeTarFile(t, tw, ".claude/session.jsonl", "transcript")
						_ = tw.Close()
					case r.URL.Path == "/wip":
						http.ServeFile(w, r, bundle)
					default:
						_, _ = w.Write([]byte(`{}`))
					}
				})
				s.workspaces["ws"].WorkspaceDir = checkout
				s.workspaces["ws"].ContainerWorkDir = checkout
				if runtime == "container" {
					useDockerThatRunsHere(t)
					s.config.Role, s.config.ContainerMode = config.RoleWorkspace, true
					if _, _, err := s.agentSessions.CreateRouted("ws", "session", "Woken", "", "project", "chat"); err != nil {
						t.Fatal(err)
					}
					previous := prepareWorkspaceForRuntime
					prepareWorkspaceForRuntime = func(context.Context, *config.Config, bootstrap.ProvisionState, *bootlog.Reporter) (bool, error) {
						return false, nil
					}
					t.Cleanup(func() { prepareWorkspaceForRuntime = previous })
				}
				rec := httptest.NewRecorder()
				s.handleRestoreAgentSession(rec, restoreRequest(context.Background()))
				var got struct {
					Status        string                 `json:"status"`
					RestoredParts *restoredSnapshotParts `json:"restoredParts"`
				}
				if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
					t.Fatalf("%v: %s", err, rec.Body.String())
				}
				want := restoredSnapshotParts{Home: true, Repository: !hostFails}
				if got.Status != "degraded" || got.RestoredParts == nil || *got.RestoredParts != want {
					t.Fatalf("restore = %s, want degraded with %+v", rec.Body.String(), want)
				}
				if !hostFails {
					if got, want := trackedAndUntracked(t, checkout), trackedAndUntracked(t, saved); got != want {
						t.Fatalf("restored\n%s\nwant\n%s", got, want)
					}
					return
				}
				// The fresh agent starts here. Files the failed restore took away would look like its own deletions.
				if got := ownWork(); got != ownBefore {
					t.Fatalf("the failed restore changed the checkout:\n%s\nwant\n%s", got, ownBefore)
				}

				down.Store(false)
				body, err := os.ReadFile(bundle)
				if err != nil {
					t.Fatal(err)
				}
				home, err := os.ReadFile(writeSnapshotTestTar(t, "session.jsonl"))
				if err != nil {
					t.Fatal(err)
				}
				uploadKeptSaveFiles(t, runtime == "container", checkout, map[string][]byte{
					"changes.bundle.0000": body[:len(body)/2], "changes.bundle.0001": body[len(body)/2:],
					"home.tar.0000": home, "unpack.sh": script,
				})
				cmd := exec.Command("sh", filepath.Join(workspace, ".private", "sam-kept-"+keptSaveFixtureID+"-unpack.sh"))
				cmd.Dir = checkout
				if out, err := cmd.CombinedOutput(); err != nil {
					t.Fatalf("unpack failed: %v\n%s", err, out)
				}
				recovered := filepath.Join(workspace, ".private", "sam-recovered-"+keptSaveFixtureID, "repository")
				if got, want := trackedAndUntracked(t, recovered), trackedAndUntracked(t, saved); got != want {
					t.Fatalf("recovered\n%s\nwant\n%s", got, want)
				}
			})
		}
	}
}

// Every command that replaces the checkout, with a Git host that refuses and one that never answers.
// Git killed by the deadline would also leave .git/index.lock behind, which blocks the next agent.
func TestReplaceSnapshotCheckoutChangesNothingWithoutTheFiles(t *testing.T) {
	for _, args := range [][]string{
		{"read-tree", "--reset", "-u"}, {"reset", "--hard"}, {"checkout", "--detach", "--force"}, {"checkout", "--force", "-B", "main"},
	} {
		for _, hangs := range []bool{false, true} {
			name := args[0] + "/host refuses"
			if hangs {
				name = args[0] + "/host never answers"
			}
			t.Run(name, func(t *testing.T) {
				t.Parallel()
				seed, remote, _ := initSnapshotRemoteRepoWithHistory(t, 4096)
				mustWriteSnapshotFile(t, seed, "added.txt", "new on main")
				mustWriteSnapshotFile(t, seed, "README.md", "changed on main")
				runGit(t, seed, "add", "added.txt")
				runGit(t, seed, "commit", "-am", "advance main")
				runGit(t, seed, "push", "origin", "main")
				url, _ := serveGitHost(t, remote)
				checkout := filepath.Join(t.TempDir(), "repo")
				runGit(t, filepath.Dir(checkout), "clone", "--filter="+config.DefaultStandaloneCloneFilter, "--branch", "main", url, checkout)
				withoutAutoMaintenance(t, checkout)
				answer := make(chan struct{})
				if !hangs {
					close(answer)
				}
				broken := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
					<-answer
					w.WriteHeader(http.StatusBadGateway)
				}))
				t.Cleanup(func() {
					if hangs {
						close(answer)
					}
					broken.Close()
				})
				runGit(t, checkout, "remote", "set-url", "origin", broken.URL+"/repo.git")
				mustWriteSnapshotFile(t, checkout, "README.md", "own work")
				state := func() string {
					return gitOutput(t, checkout, "status", "--porcelain=v1") + gitOutput(t, checkout, "hash-object", "README.md", "added.txt")
				}
				before := state()
				target := strings.TrimSpace(gitOutput(t, checkout, "rev-parse", "HEAD~1"))
				ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
				defer cancel()
				if _, err := replaceSnapshotCheckout(ctx, standaloneSnapshotGit(checkout), target, args...); err == nil {
					t.Fatal("replaced the checkout without the files")
				}
				if (ctx.Err() != nil) != hangs {
					t.Fatalf("deadline error = %v, host hangs = %v", ctx.Err(), hangs)
				}
				if got := state(); got != before {
					t.Fatalf("checkout changed: %q, want %q", got, before)
				}
				if _, err := os.Stat(filepath.Join(checkout, ".git", "index.lock")); !os.IsNotExist(err) {
					t.Fatalf("index.lock was left behind: %v", err)
				}
			})
		}
	}
}
