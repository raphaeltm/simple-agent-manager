package server

import (
	"archive/tar"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/bootlog"
	"github.com/workspace/vm-agent/internal/bootstrap"
	"github.com/workspace/vm-agent/internal/config"
)

const keptSaveFixtureID = "KEPTSAVEFIXTURE"

// Cross-boundary contract (.claude/rules/23) with recover_saved_files. The control plane builds the
// script that unpacks a kept save (apps/api/src/services/session-kept-save-unpack.ts), and its test
// pins the script to this fixture. Here the same script unpacks bundles written by the agent's own
// capture, for both runtimes.
func TestKeptSaveUnpackScriptReadsRealCaptures(t *testing.T) {
	script, err := os.ReadFile(filepath.Join("testdata", "kept-save-unpack-v1.sh"))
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
		t.Run(name, func(t *testing.T) { keptSaveUnpackRealCapture(t, name, capture, script) })
	}
}

// A failed unpack removes what it wrote, read-only folders included. Otherwise the next run would
// call the partial result usable.
func TestKeptSaveUnpackScriptRemovesAFailedResult(t *testing.T) {
	home := t.TempDir()
	writeNestedHomeFile(t, home, "readonly/file", "saved")
	if err := os.Chmod(filepath.Join(home, "readonly"), 0o555); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(filepath.Join(home, "readonly"), 0o755) })
	archive, err := os.ReadFile(mustSaveTestHome(t, localTestHome(home), zstdHomeLimits(testMiB, testMiB)).path)
	if err != nil {
		t.Fatal(err)
	}
	script, err := os.ReadFile(filepath.Join("testdata", "kept-save-unpack-v1.sh"))
	if err != nil {
		t.Fatal(err)
	}
	parts := t.TempDir()
	for name, body := range map[string][]byte{"home.tar.0000": archive, "changes.bundle.0000": []byte("not a "), "changes.bundle.0001": []byte("bundle"), "unpack.sh": script} {
		mustWriteSnapshotFile(t, parts, "sam-kept-"+keptSaveFixtureID+"-"+name, string(body))
	}
	checkout := t.TempDir()
	runGit(t, checkout, "init")
	cmd := exec.Command("sh", filepath.Join(parts, "sam-kept-"+keptSaveFixtureID+"-unpack.sh"))
	cmd.Dir = checkout
	out, err := cmd.CombinedOutput()
	if err == nil || !strings.Contains(string(out), "Home folder files:") {
		t.Fatalf("the script must fail after it unpacked the home files: %v\n%s", err, out)
	}
	assertAbsent(t, filepath.Join(parts, "sam-recovered-"+keptSaveFixtureID))
	if _, err := os.Stat(filepath.Join(parts, "sam-kept-"+keptSaveFixtureID+"-home.tar.0000")); err != nil {
		t.Fatalf("a failed unpack must keep the downloaded parts: %v", err)
	}
}

// uploadKeptSaveFiles sends files through the agent's own upload handler with no destination, as
// sendKeptSave does (apps/api/src/services/session-kept-save-transfer.ts).
func uploadKeptSaveFiles(t *testing.T, containerMode bool, checkout string, files map[string][]byte) {
	t.Helper()
	sm := newMcpTestSessionManager()
	defer sm.Stop()
	cfg := &config.Config{Role: config.RoleStandalone, WorkspaceDir: checkout, ContainerWorkDir: checkout,
		FileUploadMaxBytes: 1 << 20, FileUploadBatchMaxBytes: 1 << 20, FileUploadTimeout: 10 * time.Second}
	if containerMode {
		useDockerThatRunsHere(t)
		cfg.Role, cfg.ContainerMode = config.RoleWorkspace, true
	}
	s := &Server{config: cfg, sessionManager: sm, workspaces: map[string]*WorkspaceRuntime{
		"ws": {ID: "ws", Status: "running", WorkspaceDir: checkout, ContainerWorkDir: checkout},
	}}
	for name, body := range files {
		var form bytes.Buffer
		writer := multipart.NewWriter(&form)
		if err := writer.WriteField("destination", ""); err != nil {
			t.Fatal(err)
		}
		part, err := writer.CreateFormFile("files", "sam-kept-"+keptSaveFixtureID+"-"+name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := part.Write(body); err != nil {
			t.Fatal(err)
		}
		if err := writer.Close(); err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequest(http.MethodPost, "/workspaces/ws/files/upload", &form)
		req.SetPathValue("workspaceId", "ws")
		req.Header.Set("Content-Type", writer.FormDataContentType())
		req.AddCookie(injectSession(t, sm, "ws"))
		rec := httptest.NewRecorder()
		s.handleFileUpload(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("upload %s = %d %s", name, rec.Code, rec.Body.String())
		}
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
		for _, containerMode := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s/container=%t", tc.name, containerMode), func(t *testing.T) { degradedRestoreReportsParts(t, tc, containerMode) })
		}
	}
}

// useDockerThatRunsHere replaces the docker CLI: `docker ps` finds one container and `docker exec`
// runs its command on this machine.
func useDockerThatRunsHere(t *testing.T) {
	t.Helper()
	dir := t.TempDir()
	docker := filepath.Join(dir, "docker")
	script := "#!/bin/sh\nif [ \"$1\" = ps ]; then printf '0123456789ab\\t2026-01-01 00:00:00 +0000 UTC\\n'; exit 0; fi\n" +
		"while [ \"$1\" != 0123456789ab ]; do\n  if [ \"$1\" = -w ]; then cd \"$2\" || exit 1; shift; fi\n  shift\ndone\nshift\nexec \"$@\"\n"
	if err := os.WriteFile(docker, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	previous := dockerBinaryPath
	dockerBinaryPath = docker
	t.Cleanup(func() { dockerBinaryPath = previous })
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

	useDockerThatRunsHere(t)
	s := &Server{config: &config.Config{}}
	target := &containerSnapshotTarget{containerID: "0123456789ab"}
	names := []string{"shm", "shm/" + name, "shm/" + name + "/session.jsonl"}
	if err := s.extractContainerSnapshotSubset(context.Background(), target, "/dev", archive, "", names); err != nil {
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

func keptSaveUnpackRealCapture(t *testing.T, name string, capture func(*testing.T, string) string, script []byte) {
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
	withoutAutoMaintenance(t, checkout)
	mustWriteSnapshotFile(t, checkout, "README.md", "newer work")
	parts := filepath.Join(workspace, ".private")
	prefix := filepath.Join(parts, "sam-kept-"+keptSaveFixtureID+"-")
	body, err := os.ReadFile(bundle)
	if err != nil {
		t.Fatal(err)
	}
	// One save has a plain home archive, as before compression, and one a compressed archive
	// of several frames.
	home := t.TempDir()
	writeNestedHomeFile(t, home, ".claude/session.jsonl", "transcript\n")
	writeNestedHomeFile(t, home, "keep/notes", "kept")
	limits := zstdHomeLimits(testMiB, testMiB)
	if name == "container" {
		limits.compression = ""
	}
	archive, err := os.ReadFile(mustSaveTestHome(t, localTestHome(home), limits).path)
	if err != nil {
		t.Fatal(err)
	}
	// Split in two, as a save larger than one part is.
	uploadKeptSaveFiles(t, name == "container", checkout, map[string][]byte{
		"changes.bundle.0000": body[:len(body)/2],
		"changes.bundle.0001": body[len(body)/2:],
		"home.tar.0000":       archive,
		"unpack.sh":           script,
	})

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
	for file, want := range map[string]string{".claude/session.jsonl": "transcript\n", "keep/notes": "kept"} {
		if got, err := os.ReadFile(filepath.Join(filepath.Dir(recovered), "home", file)); err != nil || string(got) != want {
			t.Fatalf("recovered home %s = %q, %v", file, got, err)
		}
	}
	if got, err := os.ReadFile(filepath.Join(checkout, "README.md")); err != nil || string(got) != "newer work" {
		t.Fatalf("the checkout was changed: %q, %v", got, err)
	}
}

func degradedRestoreReportsParts(t *testing.T, tc struct {
	name             string
	homeFails        bool
	repositoryFails  bool
	home, repository bool
}, containerMode bool) {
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
	withoutAutoMaintenance(t, checkout)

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
	if containerMode {
		useDockerThatRunsHere(t)
		s.config.Role = config.RoleWorkspace
		// The control plane creates the session on a VM before it asks for the restore.
		if _, _, err := s.agentSessions.CreateRouted("ws", "session", "Woken", "", "project", "chat"); err != nil {
			t.Fatal(err)
		}
		s.config.ContainerMode = true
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
	want := restoredSnapshotParts{Home: tc.home, Repository: tc.repository}
	if got.Status != "degraded" || got.RestoredParts == nil || *got.RestoredParts != want {
		t.Fatalf("restore = %s, want degraded with %+v", rec.Body.String(), want)
	}
}
