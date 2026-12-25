package server

import (
	"archive/tar"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/config"
)

const keptSaveFixtureID = "KEPTSAVEFIXTURE"

// Cross-boundary contract (.claude/rules/23) with recover_saved_files. The control plane builds the
// script that unpacks a kept save (apps/api/src/services/session-kept-save-unpack.ts), and its test
// pins the script to this fixture. Here the same script unpacks bundles written by the agent's own
// capture, for both runtimes.
func TestKeptSaveUnpackScriptReadsRealCaptures(t *testing.T) {
	script, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "tests", "fixtures", "kept-save-unpack-v1.sh"))
	if err != nil {
		t.Fatal(err)
	}
	for name, capture := range map[string]func(*testing.T, string) string{
		"standalone": func(t *testing.T, repo string) string {
			_, bundle, _, err := createWIPBundle(context.Background(), repo, 1<<20)
			if err != nil {
				t.Fatal(err)
			}
			return bundle
		},
		"container": func(t *testing.T, repo string) string {
			s := &Server{config: &config.Config{Role: config.RoleStandalone}}
			_, bundle := captureContainerSnapshotBundle(t, s, &containerSnapshotTarget{workDir: repo})
			return bundle
		},
	} {
		t.Run(name, func(t *testing.T) {
			saved, remote := initSnapshotRemoteRepo(t)
			mustWriteSnapshotFile(t, saved, "unpushed.txt", "unpushed commit")
			runGit(t, saved, "add", "unpushed.txt")
			runGit(t, saved, "commit", "-m", "unpushed")
			mustWriteSnapshotFile(t, saved, "README.md", "staged")
			runGit(t, saved, "add", "README.md")
			mustWriteSnapshotFile(t, saved, "README.md", "staged and edited")
			mustWriteSnapshotFile(t, saved, "untracked.bin", "\x00\xff\r\n")
			bundle := capture(t, saved)
			t.Cleanup(func() { _ = os.Remove(bundle) })

			workspace := t.TempDir()
			checkout := filepath.Join(workspace, "repo")
			runGit(t, workspace, "clone", "--branch", "main", remote, checkout)
			mustWriteSnapshotFile(t, checkout, "README.md", "newer work")
			parts := filepath.Join(workspace, ".private")
			if err := os.Mkdir(parts, 0o700); err != nil {
				t.Fatal(err)
			}
			prefix := filepath.Join(parts, "sam-kept-"+keptSaveFixtureID+"-")
			body, err := os.ReadFile(bundle)
			if err != nil {
				t.Fatal(err)
			}
			// Split in two, as a save larger than one part is.
			for suffix, part := range map[string][]byte{"0000": body[:len(body)/2], "0001": body[len(body)/2:]} {
				if err := os.WriteFile(prefix+"changes.bundle."+suffix, part, 0o600); err != nil {
					t.Fatal(err)
				}
			}
			home, err := os.Create(prefix + "home.tar.0000")
			if err != nil {
				t.Fatal(err)
			}
			tw := tar.NewWriter(home)
			writeTarFile(t, tw, ".claude/session.jsonl", "transcript")
			if err := tw.Close(); err != nil {
				t.Fatal(err)
			}
			_ = home.Close()
			if err := os.WriteFile(prefix+"unpack.sh", script, 0o600); err != nil {
				t.Fatal(err)
			}

			cmd := exec.Command("sh", prefix+"unpack.sh")
			cmd.Dir = checkout
			if out, err := cmd.CombinedOutput(); err != nil {
				t.Fatalf("unpack failed: %v\n%s", err, out)
			}

			recovered := filepath.Join(parts, "sam-recovered-"+keptSaveFixtureID, "repository")
			for _, args := range [][]string{
				{"rev-parse", "HEAD"},
				{"status", "--porcelain=v1"},
				{"diff"},
				{"diff", "--cached"},
				{"hash-object", "untracked.bin"},
			} {
				if got, want := gitOutput(t, recovered, args...), gitOutput(t, saved, args...); got != want {
					t.Fatalf("recovered git %v = %q, want %q", args, got, want)
				}
			}
			if got, err := os.ReadFile(filepath.Join(filepath.Dir(recovered), "home", ".claude", "session.jsonl")); err != nil || string(got) != "transcript" {
				t.Fatalf("recovered home = %q, %v", got, err)
			}
			if got, err := os.ReadFile(filepath.Join(checkout, "README.md")); err != nil || string(got) != "newer work" {
				t.Fatalf("the checkout was changed: %q, %v", got, err)
			}
		})
	}
}

// A degraded restore says which saved files came back. The control plane keeps the save and words
// the chat notice from this (parseRestoredParts, apps/api/src/services/session-kept-saves.ts).
func TestDegradedRestoreReportsWhichPartsCameBack(t *testing.T) {
	for _, tc := range []struct {
		name             string
		homeFails        bool
		repositoryFails  bool
		home, repository bool
	}{
		{name: "home failed", homeFails: true},
		{name: "repository failed", repositoryFails: true, home: true},
		{name: "only the agent failed", home: true, repository: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("HOME", t.TempDir())
			saved, remote := initSnapshotRemoteRepo(t)
			mustWriteSnapshotFile(t, saved, "README.md", "uncommitted")
			base, bundle, _, err := createWIPBundle(context.Background(), saved, 1<<20)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = os.Remove(bundle) })
			checkout := filepath.Join(t.TempDir(), "repo")
			runGit(t, filepath.Dir(checkout), "clone", "--branch", "main", remote, checkout)

			var s *Server
			s, restoreRequest := newStandaloneRestoreHandlerServer(t, func(w http.ResponseWriter, r *http.Request) {
				switch {
				case strings.HasSuffix(r.URL.Path, "/session-snapshot/restore"):
					// Fences the agent's start, so a restore that gets that far still ends degraded.
					s.markEvictionFinalizing("ws")
					_ = json.NewEncoder(w).Encode(map[string]any{
						"available": true, "baseCommit": base,
						"manifest": map[string]any{"agentType": "claude-code", "acpSessionId": "saved", "baseCommit": base},
						"download": map[string]string{"home": "/home", "wip": "/wip"},
					})
				case r.URL.Path == "/home" && tc.homeFails, r.URL.Path == "/wip" && tc.repositoryFails:
					_, _ = w.Write([]byte("not an archive"))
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

			rec := httptest.NewRecorder()
			s.handleRestoreAgentSession(rec, restoreRequest(context.Background()))
			var got struct {
				Status        string                 `json:"status"`
				RestoredParts *restoredSnapshotParts `json:"restoredParts"`
			}
			if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
				t.Fatalf("%v: %s", err, rec.Body.String())
			}
			want := restoredSnapshotParts{Home: tc.home, Repository: tc.repository}
			if got.Status != "degraded" || got.RestoredParts == nil || *got.RestoredParts != want {
				t.Fatalf("restore = %s, want degraded with %+v", rec.Body.String(), want)
			}
		})
	}
}

// Six of seven production restore failures ended here: every file was extracted, but tar could not
// set the time on a home folder owned by another user and exited 2, so the restore was called
// failed. /dev/shm has the same shape: another user owns it and everyone can write in it.
func TestContainerHomeRestoreIntoFolderOwnedByAnotherUser(t *testing.T) {
	info, err := os.Stat("/dev/shm")
	if err != nil || os.Getuid() == 0 || info.Mode().Perm()&0o002 == 0 {
		t.Skip("needs a writable /dev/shm owned by another user")
	}
	name := "sam-restore-" + strings.ToLower(filepath.Base(t.TempDir())) + "-" + time.Now().Format("150405.000000000")
	restored := filepath.Join("/dev/shm", name)
	t.Cleanup(func() { _ = os.RemoveAll(restored) })

	archive := filepath.Join(t.TempDir(), "home.tar")
	file, err := os.Create(archive)
	if err != nil {
		t.Fatal(err)
	}
	tw := tar.NewWriter(file)
	for _, dir := range []string{"shm/", "shm/" + name + "/"} {
		if err := tw.WriteHeader(&tar.Header{Name: dir, Typeflag: tar.TypeDir, Mode: 0o750, ModTime: time.Unix(1_700_000_000, 0)}); err != nil {
			t.Fatal(err)
		}
	}
	writeTarFile(t, tw, "shm/"+name+"/session.jsonl", "transcript")
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	_ = file.Close()

	// A stand-in for docker that runs the command given to `docker exec` here.
	docker := filepath.Join(t.TempDir(), "docker")
	if err := os.WriteFile(docker, []byte("#!/bin/sh\nwhile [ \"$1\" != container ]; do shift; done\nshift\nexec \"$@\"\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	previous := dockerBinaryPath
	dockerBinaryPath = docker
	t.Cleanup(func() { dockerBinaryPath = previous })

	s := &Server{config: &config.Config{}}
	target := &containerSnapshotTarget{containerID: "container"}
	subset, names, err := writeSnapshotArchiveSubset(archive, "", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer os.Remove(subset)
	if err := s.extractContainerSnapshotSubset(context.Background(), target, "/dev", archive, "", subset, names); err != nil {
		t.Fatalf("restore into a folder owned by another user: %v", err)
	}
	if got, err := os.ReadFile(filepath.Join(restored, "session.jsonl")); err != nil || string(got) != "transcript" {
		t.Fatalf("restored file = %q, %v", got, err)
	}
	// The folder the restore created itself still gets its saved mode and time.
	if created, err := os.Stat(restored); err != nil || !created.ModTime().Equal(time.Unix(1_700_000_000, 0)) {
		t.Fatalf("restored folder = %v, %v; want its saved time", created, err)
	}
}
