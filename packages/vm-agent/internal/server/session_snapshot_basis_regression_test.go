package server

import (
	"context"
	"crypto/rand"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/workspace/vm-agent/internal/config"
)

// Small local changes must not repack deleted remote history, in either runtime.
func TestWIPBundleUsesLiveRemoteHistory(t *testing.T) {
	// Git maintenance may detach after a fetch and race TempDir cleanup. These
	// disposable repositories need no maintenance; keep all fixture work owned
	// by the test so CI observes capture/restore rather than background repacking.
	gitConfig := filepath.Join(t.TempDir(), "gitconfig")
	if err := os.WriteFile(gitConfig, []byte("[gc]\n auto = 0\n[maintenance]\n auto = false\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("GIT_CONFIG_GLOBAL", gitConfig)
	for _, runtime := range []string{"standalone", "container"} {
		for _, scenario := range []string{"absent-default", "stale-default", "restarted-default", "restarted-default-ahead-archive", "advanced-default", "shallow", "uncommitted-only"} {
			t.Run(runtime+"/"+scenario, func(t *testing.T) {
				const historyBytes = 8 << 20
				repo, remote, tip := initSnapshotRemoteRepoWithHistory(t, historyBytes)
				runGit(t, remote, "symbolic-ref", "HEAD", "refs/heads/main")
				cloneBranch := "main"
				remoteBlob := ""
				remoteCommitBlob := ""
				switch scenario {
				case "absent-default":
					runGit(t, repo, "symbolic-ref", "--delete", "refs/remotes/origin/HEAD")
				case "stale-default":
					runGit(t, repo, "update-ref", "refs/remotes/origin/main", tip+"~2")
				case "restarted-default", "restarted-default-ahead-archive":
					if scenario == "restarted-default-ahead-archive" {
						runGit(t, remote, "config", "uploadpack.allowFilter", "true")
						peer := cloneSnapshotRemote(t, remote)
						runGit(t, peer, "config", "user.name", "Snapshot fixture")
						runGit(t, peer, "config", "user.email", "snapshot@localhost")
						mustWriteSnapshotFile(t, peer, "published-after-session-clone.txt", "published elsewhere")
						runGit(t, peer, "add", ".")
						runGit(t, peer, "commit", "-m", "advance old default before restart")
						remoteCommitBlob = gitOutput(t, peer, "rev-parse", "HEAD:published-after-session-clone.txt")
						runGit(t, peer, "push", "origin", "main")
						runGit(t, peer, "tag", "-a", "archive/history", "HEAD", "-m", "retained newer history")
						runGit(t, peer, "push", "origin", "refs/tags/archive/history")
						// An ordinary annotated tag names a blob. It must not be downloaded
						// merely because retained commit-archive metadata needs refreshing.
						body := make([]byte, 4<<20)
						if _, err := rand.Read(body); err != nil {
							t.Fatal(err)
						}
						binaryPath := filepath.Join(peer, "unrelated-tagged.bin")
						if err := os.WriteFile(binaryPath, body, 0o600); err != nil {
							t.Fatal(err)
						}
						remoteBlob = gitOutput(t, peer, "hash-object", "-w", binaryPath)
						runGit(t, peer, "tag", "-a", "binary-release", remoteBlob, "-m", "binary tag")
						runGit(t, peer, "push", "origin", "refs/tags/binary-release")
					} else {
						runGit(t, repo, "tag", "-a", "archive/history", tip, "-m", "retained history")
						runGit(t, repo, "push", "origin", "refs/tags/archive/history")
					}
					// Change the remote default to an unrelated root. Only the annotated
					// archive tag keeps the old history fetchable by a later wake.
					tree := gitOutput(t, repo, "rev-parse", tip+"^{tree}")
					newRoot := gitOutput(t, repo, "commit-tree", tree, "-m", "new root")
					runGit(t, repo, "push", "origin", newRoot+":refs/heads/restarted")
					runGit(t, remote, "symbolic-ref", "HEAD", "refs/heads/restarted")
					runGit(t, remote, "update-ref", "-d", "refs/heads/main")
					runGit(t, repo, "fetch", "--no-tags", "origin")
					runGit(t, repo, "remote", "set-head", "origin", "restarted")
					cloneBranch = "restarted"
				case "advanced-default":
					runGit(t, remote, "config", "uploadpack.allowFilter", "true")
					remoteBlob = advanceSnapshotRemoteWithBlob(t, remote)
					// Source is deliberately not fetched: the advertised default tip is
					// absent, although this session's cached default is still its ancestor.
					newTip := gitOutput(t, remote, "rev-parse", "refs/heads/main")
					if _, err := runStandaloneGitCommand(context.Background(), repo, []string{"GIT_NO_LAZY_FETCH=1"}, "cat-file", "-e", newTip); err == nil {
						t.Fatal("precondition: source already has the advanced remote tip")
					}
				case "shallow":
					shallow := filepath.Join(t.TempDir(), "shallow")
					runGit(t, filepath.Dir(shallow), "clone", "--depth=1", "--branch=main", "file://"+remote, shallow)
					runGit(t, shallow, "config", "user.name", "Snapshot fixture")
					runGit(t, shallow, "config", "user.email", "snapshot@localhost")
					if got := gitOutput(t, shallow, "rev-parse", "--is-shallow-repository"); got != "true" {
						t.Fatalf("precondition: shallow = %s", got)
					}
					repo = shallow
				}
				wantHead := ""
				if scenario == "uncommitted-only" {
					runGit(t, repo, "checkout", "-b", "sam/live-basis")
					wantHead = gitOutput(t, repo, "rev-parse", "HEAD")
					mustWriteSnapshotFile(t, repo, "README.md", "uncommitted edit")
					mustWriteSnapshotFile(t, repo, "untracked.txt", "untracked work")
					mustWriteSnapshotFile(t, repo, "staged.txt", "staged content")
					runGit(t, repo, "add", "staged.txt")
					mustWriteSnapshotFile(t, repo, "staged.txt", "staged plus unstaged")
				} else {
					wantHead = writeLocalTaskWork(t, repo, "sam/live-basis")
				}
				beforeStatus := gitOutput(t, repo, "status", "--porcelain=v1")
				beforeConfig := gitOutput(t, repo, "config", "--local", "--list")
				state, path, err := captureBasisRegressionBundle(t, runtime, repo)
				if err != nil {
					t.Fatal(err)
				}
				defer os.Remove(path)
				if got := gitOutput(t, repo, "config", "--local", "--list"); got != beforeConfig {
					t.Fatalf("capture changed repository configuration:\nwant %s\n got %s", beforeConfig, got)
				}
				prereqs, err := snapshotBundlePrerequisites(path)
				if err != nil {
					t.Fatal(err)
				}
				t.Logf("history=%d bundle=%d prerequisites=%v", historyBytes, bundleSize(t, path), prereqs)
				if bundleSize(t, path) > historyBytes/16 {
					t.Fatalf("WIP repacks remote history: %d bytes", bundleSize(t, path))
				}
				if len(prereqs) == 0 {
					t.Fatal("WIP has no remote-history prerequisite")
				}
				if remoteBlob != "" {
					if _, err := runStandaloneGitCommand(context.Background(), repo, []string{"GIT_NO_LAZY_FETCH=1"}, "cat-file", "-e", remoteBlob); err == nil {
						t.Fatal("capture fetched the remote-only blob while resolving a basis")
					}
				}
				if remoteCommitBlob != "" {
					if _, err := runStandaloneGitCommand(context.Background(), repo, []string{"GIT_NO_LAZY_FETCH=1"}, "cat-file", "-e", remoteCommitBlob); err == nil {
						t.Fatal("capture fetched a blob from the archive commit while resolving metadata")
					}
				}
				// A restart wake intentionally lacks the archived prerequisite. Restore
				// must fetch it, rather than passing only because clone fetched all tags.
				restored := filepath.Join(t.TempDir(), "restored")
				runGit(t, filepath.Dir(restored), "clone", "--single-branch", "--no-tags", "--branch", cloneBranch, "file://"+remote, restored)
				if strings.HasPrefix(scenario, "restarted-default") {
					if _, err := runStandaloneGitCommand(context.Background(), restored, nil, "cat-file", "-e", tip); err == nil {
						t.Fatal("precondition: restart clone already has old history")
					}
				}
				restoreBasisRegressionBundle(t, runtime, restored, path, state)
				if scenario == "uncommitted-only" {
					if got := gitOutput(t, restored, "rev-parse", "HEAD"); got != wantHead {
						t.Fatalf("restored HEAD = %s, want %s", got, wantHead)
					}
					if got := gitOutput(t, restored, "show", ":staged.txt"); got != "staged content" {
						t.Fatalf("staged content = %q", got)
					}
					for path, want := range map[string]string{"README.md": "uncommitted edit", "untracked.txt": "untracked work", "staged.txt": "staged plus unstaged"} {
						got, err := os.ReadFile(filepath.Join(restored, path))
						if err != nil || string(got) != want {
							t.Fatalf("restored %s = %q (%v), want %q", path, got, err, want)
						}
					}
				} else {
					assertRestoredLocalTaskWork(t, restored, wantHead, "sam/live-basis")
				}
				if got := gitOutput(t, restored, "status", "--porcelain=v1"); got != beforeStatus {
					t.Fatalf("status changed on round trip:\nwant %s\n got %s", beforeStatus, got)
				}
			})
		}
	}
}

// A branch can disappear after capture as its PR is closed. Its unmerged
// commits must travel inside WIP, even while the remote still advertises them.
func TestWIPBundleSurvivesFeatureBranchDeletionAfterCapture(t *testing.T) {
	for _, runtime := range []string{"standalone", "container"} {
		t.Run(runtime, func(t *testing.T) {
			repo, remote, _ := initSnapshotRemoteRepoWithHistory(t, 4096)
			runGit(t, remote, "symbolic-ref", "HEAD", "refs/heads/main")
			wantHead := writeLocalTaskWork(t, repo, "sam/deleted-after-capture")
			runGit(t, repo, "push", "origin", "HEAD:refs/heads/sam/deleted-after-capture")
			state, path, err := captureBasisRegressionBundle(t, runtime, repo)
			if err != nil {
				t.Fatal(err)
			}
			defer os.Remove(path)
			runGit(t, remote, "update-ref", "-d", "refs/heads/sam/deleted-after-capture")
			// A local-path clone hardlinks even unreachable objects. Use real Git
			// transport, and prune the disposable remote so raw-SHA fetching cannot
			// accidentally recover a commit the bundle should have preserved.
			runGit(t, remote, "reflog", "expire", "--expire=now", "--all")
			runGit(t, remote, "gc", "--prune=now")
			restored := filepath.Join(t.TempDir(), "restored")
			runGit(t, filepath.Dir(restored), "clone", "--branch", "main", "file://"+remote, restored)
			if _, err := runStandaloneGitCommand(context.Background(), restored, nil, "cat-file", "-e", wantHead); err == nil {
				t.Fatal("precondition: fresh clone already has deleted branch commit")
			}
			restoreBasisRegressionBundle(t, runtime, restored, path, state)
			assertRestoredLocalTaskWork(t, restored, wantHead, "sam/deleted-after-capture")
		})
	}
}

// Git normally ignores unsupported --filter requests and downloads all objects.
// A capability refusal must occur before that expensive fetch can begin.
func TestWIPBundleRejectsUnfilteredDefaultHistoryRefresh(t *testing.T) {
	for _, runtime := range []string{"standalone", "container"} {
		t.Run(runtime, func(t *testing.T) {
			repo, remote, _ := initSnapshotRemoteRepoWithHistory(t, 4096)
			runGit(t, remote, "symbolic-ref", "HEAD", "refs/heads/main")
			runGit(t, remote, "config", "uploadpack.allowFilter", "false")
			blob := advanceSnapshotRemoteWithBlob(t, remote)
			writeLocalTaskWork(t, repo, "sam/unfiltered-refusal")
			_, path, err := captureBasisRegressionBundle(t, runtime, repo)
			if path != "" {
				defer os.Remove(path)
			}
			if err == nil || !strings.Contains(err.Error(), "commit-only fetch support") {
				t.Fatalf("capture error = %v, want explicit filter-support refusal", err)
			}
			if path != "" {
				t.Fatalf("rejected capture returned an artifact: %s", path)
			}
			if _, err := runStandaloneGitCommand(context.Background(), repo, []string{"GIT_NO_LAZY_FETCH=1"}, "cat-file", "-e", blob); err == nil {
				t.Fatal("unsupported filter downloaded remote-only blob")
			}
		})
	}
}

func captureBasisRegressionBundle(t *testing.T, runtime, repo string) (snapshotGitState, string, error) {
	t.Helper()
	var state snapshotGitState
	var path string
	var err error
	if runtime == "standalone" {
		_, path, _, err = createWIPBundleWithGitState(context.Background(), repo, 1<<20, &state)
	} else {
		server := &Server{config: &config.Config{Role: config.RoleStandalone}}
		_, path, _, err = server.createContainerWIPBundleWithGitState(context.Background(), &containerSnapshotTarget{workDir: repo}, 1<<20, 1<<30, nil, &state)
	}
	return state, path, err
}

func restoreBasisRegressionBundle(t *testing.T, runtime, restored, path string, state snapshotGitState) {
	t.Helper()
	if runtime == "standalone" {
		restoreStandaloneSnapshotBundle(t, restored, path, state)
	} else {
		restoreContainerSnapshotBundle(t, &Server{config: &config.Config{Role: config.RoleStandalone}}, restored, path, state)
	}
}

func advanceSnapshotRemoteWithBlob(t *testing.T, remote string) string {
	t.Helper()
	peer := cloneSnapshotRemote(t, remote)
	runGit(t, peer, "config", "user.name", "Snapshot fixture")
	runGit(t, peer, "config", "user.email", "snapshot@localhost")
	body := make([]byte, 4<<20)
	if _, err := rand.Read(body); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(peer, "remote-only.bin"), body, 0o600); err != nil {
		t.Fatal(err)
	}
	runGit(t, peer, "add", "remote-only.bin")
	runGit(t, peer, "commit", "-m", "advance remote outside sleeping session")
	blob := gitOutput(t, peer, "rev-parse", "HEAD:remote-only.bin")
	runGit(t, peer, "push", "origin", "main")
	return blob
}

// Tags may name blobs rather than commits. Resolving a snapshot basis must not
// download an unrelated large tagged blob into a session that never used it.
func TestWIPBundleDoesNotFetchUnrelatedBlobTag(t *testing.T) {
	for _, runtime := range []string{"standalone", "container"} {
		t.Run(runtime, func(t *testing.T) {
			repo, remote, _ := initSnapshotRemoteRepoWithHistory(t, 4096)
			runGit(t, remote, "symbolic-ref", "HEAD", "refs/heads/main")
			runGit(t, remote, "config", "uploadpack.allowFilter", "true")
			peer := cloneSnapshotRemote(t, remote)
			blobPath := filepath.Join(peer, "unrelated.bin")
			data := make([]byte, 4<<20)
			if _, err := rand.Read(data); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(blobPath, data, 0o600); err != nil {
				t.Fatal(err)
			}
			blob := gitOutput(t, peer, "hash-object", "-w", blobPath)
			runGit(t, peer, "tag", "archive/binary-release", blob)
			runGit(t, peer, "push", "origin", "refs/tags/archive/binary-release")
			writeLocalTaskWork(t, repo, "sam/unrelated-tag")
			_, path, err := captureBasisRegressionBundle(t, runtime, repo)
			if path != "" {
				defer os.Remove(path)
			}
			if err != nil {
				t.Fatal(err)
			}
			if _, err := runStandaloneGitCommand(context.Background(), repo, []string{"GIT_NO_LAZY_FETCH=1"}, "cat-file", "-e", blob); err == nil {
				t.Fatal("capture fetched unrelated tagged blob")
			}
		})
	}
}

// Ordinary tags do not promise retained history. Closing a release experiment
// and deleting its tag after capture must not remove the session's recovery point.
func TestWIPBundleSurvivesTemporaryTagDeletionAfterCapture(t *testing.T) {
	for _, runtime := range []string{"standalone", "container"} {
		t.Run(runtime, func(t *testing.T) {
			repo, remote, _ := initSnapshotRemoteRepoWithHistory(t, 4096)
			runGit(t, remote, "symbolic-ref", "HEAD", "refs/heads/main")
			wantHead := writeLocalTaskWork(t, repo, "sam/temporary-tag")
			runGit(t, repo, "tag", "temporary-release", wantHead)
			runGit(t, repo, "push", "origin", "refs/tags/temporary-release")
			state, path, err := captureBasisRegressionBundle(t, runtime, repo)
			if err != nil {
				t.Fatal(err)
			}
			defer os.Remove(path)
			runGit(t, remote, "update-ref", "-d", "refs/tags/temporary-release")
			runGit(t, remote, "reflog", "expire", "--expire=now", "--all")
			runGit(t, remote, "gc", "--prune=now")
			restored := filepath.Join(t.TempDir(), "restored")
			runGit(t, filepath.Dir(restored), "clone", "--branch", "main", "file://"+remote, restored)
			if _, err := runStandaloneGitCommand(context.Background(), restored, nil, "cat-file", "-e", wantHead); err == nil {
				t.Fatal("precondition: fresh clone already has temporary-tag commit")
			}
			restoreBasisRegressionBundle(t, runtime, restored, path, state)
			assertRestoredLocalTaskWork(t, restored, wantHead, "sam/temporary-tag")
		})
	}
}

// Model an old Git that ignores GIT_NO_LAZY_FETCH. Local object probes must
// still refuse network access, without disabling the deliberate metadata fetch.
func TestSnapshotLocalPublishedProbeBlocksLegacyLazyFetch(t *testing.T) {
	for _, runtime := range []string{"standalone", "container"} {
		t.Run(runtime, func(t *testing.T) {
			seed, remote := initSnapshotRemoteRepo(t)
			runGit(t, remote, "symbolic-ref", "HEAD", "refs/heads/main")
			runGit(t, remote, "config", "uploadpack.allowFilter", "true")
			blob := gitOutput(t, seed, "rev-parse", "HEAD:README.md")
			partial := filepath.Join(t.TempDir(), "partial")
			runGit(t, filepath.Dir(partial), "clone", "--filter=blob:none", "--no-checkout", "--no-tags", "--single-branch", "--branch=main", "file://"+remote, partial)
			t.Setenv("GIT_NO_LAZY_FETCH", "0")
			// This modern-Git-only precondition read cannot materialize the fixture.
			if _, err := runStandaloneGitCommand(context.Background(), partial, []string{"GIT_NO_LAZY_FETCH=1"}, "cat-file", "-e", blob); err == nil {
				t.Fatal("precondition: partial clone already contains the README blob")
			}
			raw := standaloneSnapshotGitWithInput(partial)
			if runtime == "container" {
				server := &Server{config: &config.Config{Role: config.RoleStandalone}}
				raw = server.containerSnapshotGitWithInput(&containerSnapshotTarget{workDir: partial})
			}
			withoutNoLazyEnv := func(ctx context.Context, env []string, input []byte, args ...string) (string, error) {
				filtered := make([]string, 0, len(env))
				for _, entry := range env {
					if !strings.HasPrefix(entry, "GIT_NO_LAZY_FETCH=") {
						filtered = append(filtered, entry)
					}
				}
				return raw(ctx, filtered, input, args...)
			}
			basis, missing, err := snapshotLocalPublishedTips(context.Background(), withoutNoLazyEnv, []string{blob})
			// Git without the environment support may fail closed when its attempted
			// lazy fetch is denied, rather than returning a normal missing-object row.
			if err != nil {
				if !strings.Contains(err.Error(), "not allowed") {
					t.Fatalf("unexpected probe failure: %v", err)
				}
			} else if len(basis) != 0 || len(missing) != 1 || missing[0] != blob {
				t.Fatalf("local-only probe fetched a missing blob: basis=%v missing=%v", basis, missing)
			}
			if _, err := runStandaloneGitCommand(context.Background(), partial, []string{"GIT_NO_LAZY_FETCH=1"}, "cat-file", "-e", blob); err == nil {
				t.Fatal("local-only probe materialized the missing blob")
			}
			// The remote is reachable and would provide the object without the command
			// guard, so this test cannot pass just because the fixture is disconnected.
			control, err := raw(context.Background(), nil, []byte(blob+"\n"), "cat-file", "--batch-check=%(objectname) %(objecttype)")
			if err != nil || !strings.Contains(control, blob+" blob") {
				t.Fatalf("unguarded control did not lazily fetch: output=%q err=%v", control, err)
			}
		})
	}
}
