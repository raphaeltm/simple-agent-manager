package server

import (
	"context"
	"io"
	"net/http"
	"net/http/cgi"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/workspace/vm-agent/internal/config"
)

// A chat works on a branch with several pushed commits. Its clone has no old file contents, and the
// Git host stops helping when the chat goes to sleep: it lists its branches but refuses downloads, or
// answers nothing at all. The save must still hold everything that is only in this workspace, and a
// wake with a working host must bring it back exactly.
func TestSaveOnPushedBranchDoesNotNeedTheGitHost(t *testing.T) {
	for _, runtime := range []string{"standalone", "container"} {
		for _, outage := range []string{"refuses downloads", "refuses everything", "never answers", "refuses downloads after main moved"} {
			t.Run(runtime+"/"+outage, func(t *testing.T) {
				if outage == "never answers" {
					t.Setenv("GIT_HTTP_LOW_SPEED_TIME", "1") // instead of the agent's minute
				}
				seed, remote, _ := initSnapshotRemoteRepoWithHistory(t, 4096)
				runGit(t, seed, "checkout", "-b", "sam/pushed")
				for _, body := range []string{"first pushed version", "second pushed version", "third pushed version"} {
					mustWriteSnapshotFile(t, seed, "pushed.txt", body)
					runGit(t, seed, "add", "pushed.txt")
					runGit(t, seed, "commit", "-m", body)
				}
				runGit(t, seed, "push", "origin", "sam/pushed")
				runGit(t, remote, "config", "uploadpack.allowFilter", "true")
				runGit(t, remote, "config", "uploadpack.allowAnySHA1InWant", "true")
				var down atomic.Bool
				backend := &cgi.Handler{Path: standaloneGitBinaryPath, Args: []string{"http-backend"},
					Env: []string{"GIT_PROJECT_ROOT=" + filepath.Dir(remote), "GIT_HTTP_EXPORT_ALL=1"}}
				host := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					body, _ := io.ReadAll(r.Body)
					if down.Load() && outage == "never answers" {
						<-r.Context().Done()
						return
					}
					if down.Load() && (outage == "refuses everything" || strings.Contains(string(body), "command=fetch")) {
						w.WriteHeader(http.StatusTooManyRequests)
						return
					}
					r.Body = io.NopCloser(strings.NewReader(string(body)))
					backend.ServeHTTP(w, r)
				}))
				t.Cleanup(host.Close)
				clone := func(name string) string {
					dir := filepath.Join(t.TempDir(), name)
					runGit(t, filepath.Dir(dir), "clone", "--filter="+config.DefaultStandaloneCloneFilter, "--branch", "sam/pushed", host.URL+"/"+filepath.Base(remote), dir)
					return dir
				}
				saved := clone("saved")
				runGit(t, saved, "config", "user.name", "Snapshot fixture")
				runGit(t, saved, "config", "user.email", "snapshot@localhost")
				wantHead := writeLocalTaskWork(t, saved, "sam/local")
				if outage == "refuses downloads after main moved" {
					runGit(t, seed, "checkout", "main")
					mustWriteSnapshotFile(t, seed, "moved.txt", "new on main")
					runGit(t, seed, "add", "moved.txt")
					runGit(t, seed, "commit", "-m", "advance main")
					runGit(t, seed, "push", "origin", "main")
				}

				down.Store(true)
				state, bundle, err := captureBasisRegressionBundle(t, runtime, saved)
				if err != nil {
					t.Fatalf("the work was not saved: %v", err)
				}
				t.Cleanup(func() { _ = os.Remove(bundle) })
				down.Store(false)

				restored := clone("restored")
				restoreBasisRegressionBundle(t, runtime, restored, bundle, state)
				assertRestoredLocalTaskWork(t, restored, wantHead, "sam/local")
				if got, want := gitOutput(t, restored, "log", "--format=%H"), gitOutput(t, saved, "log", "--format=%H"); got != want {
					t.Fatalf("history = %s, want %s", got, want)
				}
			})
		}
	}
}

// The commits of a pushed branch are in the save whenever their files are on disk, as they are for work
// the agent did here. The branch can then be deleted during the sleep, even if the Git host was down
// when the chat went to sleep.
func TestSaveWithoutTheGitHostKeepsPushedCommitsThatAreOnDisk(t *testing.T) {
	for _, runtime := range []string{"standalone", "container"} {
		t.Run(runtime, func(t *testing.T) {
			_, remote, _ := initSnapshotRemoteRepoWithHistory(t, 4096)
			runGit(t, remote, "config", "uploadpack.allowFilter", "true")
			saved := filepath.Join(t.TempDir(), "saved")
			runGit(t, filepath.Dir(saved), "clone", "--filter="+config.DefaultStandaloneCloneFilter, "file://"+remote, saved)
			runGit(t, saved, "config", "user.name", "Snapshot fixture")
			runGit(t, saved, "config", "user.email", "snapshot@localhost")
			wantHead := writeLocalTaskWork(t, saved, "sam/pushed")
			runGit(t, saved, "push", "origin", "sam/pushed")
			runGit(t, saved, "remote", "set-url", "origin", filepath.Join(t.TempDir(), "gone.git"))

			state, bundle, err := captureBasisRegressionBundle(t, runtime, saved)
			if err != nil {
				t.Fatalf("the work was not saved: %v", err)
			}
			t.Cleanup(func() { _ = os.Remove(bundle) })
			runGit(t, remote, "update-ref", "-d", "refs/heads/sam/pushed")
			runGit(t, remote, "gc", "--prune=now", "--quiet")

			restored := filepath.Join(t.TempDir(), "restored")
			runGit(t, filepath.Dir(restored), "clone", "file://"+remote, restored)
			restoreBasisRegressionBundle(t, runtime, restored, bundle, state)
			assertRestoredLocalTaskWork(t, restored, wantHead, "sam/pushed")
		})
	}
}

// Without anything published to build on, a failed capture stays a failure: it must not leave
// unpublished work out silently.
func TestSaveWithoutPublishedHistoryReportsTheFailure(t *testing.T) {
	seed, _, _ := initSnapshotRemoteRepoWithHistory(t, 4096)
	runGit(t, seed, "remote", "set-url", "origin", filepath.Join(t.TempDir(), "gone.git"))
	for _, ref := range strings.Fields(gitOutput(t, seed, "for-each-ref", "--format=%(refname)", "refs/remotes")) {
		runGit(t, seed, "update-ref", "-d", ref)
	}
	if _, bundle, _, err := createWIPBundleWithGitState(context.Background(), seed, 1<<20, nil); err == nil {
		_ = os.Remove(bundle)
		t.Fatal("saved without knowing what is published")
	}
}
