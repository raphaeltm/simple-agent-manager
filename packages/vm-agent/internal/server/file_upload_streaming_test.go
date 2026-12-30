package server

import (
	"context"
	"crypto/sha256"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/persistence"
)

func TestFileUploadRetryReplacesCrashResidueWithoutSharingOldWriter(t *testing.T) {
	for _, container := range []bool{false, true} {
		t.Run(fmt.Sprintf("container=%t", container), func(t *testing.T) {
			s, dir, cookie := uploadTestServer(t, container, 1024, 1024)
			destination := filepath.Join(dir, "synthetic-0.bin")
			temporary := filepath.Join(dir, fmt.Sprintf(".sam-upload-%x", sha256.Sum256([]byte(destination))))
			old, err := os.Create(temporary)
			if err != nil {
				t.Fatal(err)
			}
			defer old.Close()
			_, _ = old.WriteString("partial prior attempt")
			if rec := sendSyntheticUpload(t, s, cookie, 64); rec.Code != http.StatusOK {
				t.Fatalf("retry failed: %d %s", rec.Code, rec.Body.String())
			}
			// Simulate a Docker exec whose fd outlived its agent. It cannot change the retry.
			_, _ = old.WriteAt([]byte("late old writer"), 0)
			stored, err := os.ReadFile(destination)
			if err != nil || len(stored) != 64 || strings.Trim(string(stored), "\x07") != "" {
				t.Fatalf("retry shared old inode: size=%d error=%v", len(stored), err)
			}
			entries, _ := os.ReadDir(dir)
			if len(entries) != 1 {
				t.Fatalf("crash residue remains: %v", entries)
			}
		})
	}
}

func TestFileUploadCommitFailureDoesNotCreateDuplicateOrLeavePartial(t *testing.T) {
	for _, container := range []bool{false, true} {
		t.Run(fmt.Sprintf("container=%t", container), func(t *testing.T) {
			s, dir, cookie := uploadTestServer(t, container, 1024, 1024)
			if err := os.Mkdir(filepath.Join(dir, "synthetic-0.bin"), 0o700); err != nil {
				t.Fatal(err)
			}
			rec := sendSyntheticUpload(t, s, cookie, 64)
			if rec.Code != http.StatusInternalServerError {
				t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
			}
			entries, _ := os.ReadDir(dir)
			if len(entries) != 1 || !entries[0].IsDir() {
				t.Fatalf("failed commit left upload: %v", entries)
			}
			children, _ := os.ReadDir(filepath.Join(dir, "synthetic-0.bin"))
			if len(children) != 0 {
				t.Fatalf("upload duplicated inside destination directory: %v", children)
			}
		})
	}
}

func TestFileUploadRefusesWorkspaceStoppedWhileWaitingToPublish(t *testing.T) {
	s, dir, cookie := uploadTestServer(t, false, 1024, 1024)
	lock := s.workspaceLifecycleLock("upload-stream")
	if err := lock.Lock(context.Background()); err != nil {
		t.Fatal(err)
	}
	locked := true
	defer func() {
		if locked {
			lock.Unlock()
		}
	}()
	finished := make(chan *httptest.ResponseRecorder, 1)
	go func() { finished <- sendSyntheticUpload(t, s, cookie, 64) }()
	deadline := time.Now().Add(2 * time.Second)
	for {
		s.workspaceLifecycleMu.Lock()
		queued := s.workspaceLifecycleLocks["upload-stream"].users > 1
		s.workspaceLifecycleMu.Unlock()
		if queued {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("upload did not reach publication barrier")
		}
		time.Sleep(time.Millisecond)
	}
	// This is the same status writer the stop handler runs under this lifecycle lock.
	if !s.casWorkspaceStatus("upload-stream", []string{"running"}, "stopped") {
		t.Fatal("stop did not apply")
	}
	lock.Unlock()
	locked = false
	rec := <-finished
	if rec.Code != http.StatusConflict {
		t.Fatalf("stopped workspace accepted upload: %d %s", rec.Code, rec.Body.String())
	}
	entries, _ := os.ReadDir(dir)
	if len(entries) != 0 {
		t.Fatalf("stopped workspace was mutated: %v", entries)
	}
}

func TestFileUploadRefusesDeletionAndEvictionPublication(t *testing.T) {
	for _, container := range []bool{false, true} {
		for _, condition := range []string{"deleting", "evicting"} {
			t.Run(fmt.Sprintf("container=%t/%s", container, condition), func(t *testing.T) {
				s, dir, cookie := uploadTestServer(t, container, 1024, 1024)
				if condition == "deleting" {
					store, err := persistence.Open(filepath.Join(t.TempDir(), "upload.db"))
					if err != nil {
						t.Fatal(err)
					}
					s.store = store
					t.Cleanup(func() { _ = store.Close() })
					if err := store.PutWorkspaceDeletion("upload-stream", "pending"); err != nil {
						t.Fatal(err)
					}
				} else {
					s.evictionFinalizing.Store("upload-stream", struct{}{})
				}
				rec := sendSyntheticUpload(t, s, cookie, 64)
				if rec.Code != http.StatusConflict {
					t.Fatalf("publication accepted: %d %s", rec.Code, rec.Body.String())
				}
				entries, err := os.ReadDir(dir)
				if err != nil || len(entries) != 0 {
					t.Fatalf("workspace mutated: %v %v", entries, err)
				}
			})
		}
	}
}

type syntheticUploadReader struct{}

func TestFileUploadSpoolHasNoNameWhileOwned(t *testing.T) {
	reader := multipart.NewReader(strings.NewReader("--fixture\r\nContent-Disposition: form-data; name=\"files\"; filename=\"tiny.bin\"\r\n\r\ntest\r\n--fixture--\r\n"), "fixture")
	part, err := reader.NextPart()
	if err != nil {
		t.Fatal(err)
	}
	file, size, failure := stageFileUpload(part, 1024, 1024)
	if failure != nil {
		t.Fatal(failure)
	}
	defer file.Close()
	if size != 4 {
		t.Fatalf("size=%d", size)
	}
	if _, err := os.Stat(file.Name()); !os.IsNotExist(err) {
		t.Fatalf("process death could orphan named spool: %v", err)
	}
	bytes, err := io.ReadAll(file)
	if err != nil || string(bytes) != "test" {
		t.Fatalf("unlinked fd is unreadable: %q, %v", bytes, err)
	}
}

func (syntheticUploadReader) Read(p []byte) (int, error) {
	for i := range p {
		p[i] = 7
	}
	return len(p), nil
}

func uploadTestServer(t *testing.T, container bool, maxBytes, batchBytes int64) (*Server, string, *http.Cookie) {
	t.Helper()
	dir := t.TempDir()
	sm := newMcpTestSessionManager()
	t.Cleanup(sm.Stop)
	cfg := &config.Config{Role: config.RoleStandalone, WorkspaceDir: dir, ContainerWorkDir: dir,
		FileUploadMaxBytes: maxBytes, FileUploadBatchMaxBytes: batchBytes, FileUploadTimeout: 10 * time.Second}
	if container {
		useDockerThatRunsHere(t)
		cfg.Role, cfg.ContainerMode = config.RoleWorkspace, true
	}
	s := &Server{config: cfg, sessionManager: sm, workspaces: map[string]*WorkspaceRuntime{
		"upload-stream": {ID: "upload-stream", Status: "running", WorkspaceDir: dir, ContainerWorkDir: dir},
	}}
	return s, dir, injectSession(t, sm, "upload-stream")
}

// The request, multipart encoder, parser and exec stdin all stream; no fixture owns file-sized bytes.
func sendSyntheticUpload(t *testing.T, s *Server, cookie *http.Cookie, sizes ...int64) *httptest.ResponseRecorder {
	t.Helper()
	reader, writer := io.Pipe()
	form := multipart.NewWriter(writer)
	finished := make(chan error, 1)
	go func() {
		err := form.WriteField("destination", ".")
		for i, size := range sizes {
			if err != nil {
				break
			}
			var part io.Writer
			part, err = form.CreateFormFile("files", fmt.Sprintf("synthetic-%d.bin", i))
			if err == nil {
				_, err = io.CopyN(part, syntheticUploadReader{}, size)
			}
		}
		if err == nil {
			err = form.Close()
		}
		_ = writer.CloseWithError(err)
		finished <- err
	}()
	req := httptest.NewRequest(http.MethodPost, "/workspaces/upload-stream/files/upload", reader)
	req.SetPathValue("workspaceId", "upload-stream")
	req.Header.Set("Content-Type", form.FormDataContentType())
	req.AddCookie(cookie)
	rec := httptest.NewRecorder()
	s.handleFileUpload(rec, req)
	_ = reader.Close()
	<-finished
	return rec
}

func TestFileUploadStreamsAtLimitAndRepeatsWithoutDuplicates(t *testing.T) {
	const size = int64(50 * 1024 * 1024)
	for _, container := range []bool{false, true} {
		t.Run(fmt.Sprintf("container=%t", container), func(t *testing.T) {
			s, dir, cookie := uploadTestServer(t, container, size, size)
			for attempt := 0; attempt < 2; attempt++ {
				runtime.GC()
				var before, after runtime.MemStats
				runtime.ReadMemStats(&before)
				rec := sendSyntheticUpload(t, s, cookie, size)
				runtime.ReadMemStats(&after)
				if rec.Code != http.StatusOK {
					t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
				}
				// Independent of fixture size: io.ReadAll allocates >100 MiB for this file on main.
				if allocated := after.TotalAlloc - before.TotalAlloc; allocated > 16*1024*1024 {
					t.Errorf("upload allocated %d bytes; want bounded buffers below 16 MiB", allocated)
				}
			}
			file, err := os.Open(filepath.Join(dir, "synthetic-0.bin"))
			if err != nil {
				t.Fatal(err)
			}
			defer file.Close()
			hash := sha256.New()
			count, err := io.Copy(hash, file)
			if err != nil || count != size {
				t.Fatalf("size=%d error=%v", count, err)
			}
			want := sha256.New()
			_, _ = io.CopyN(want, syntheticUploadReader{}, size)
			if string(hash.Sum(nil)) != string(want.Sum(nil)) {
				t.Fatal("file checksum differs")
			}
			entries, err := os.ReadDir(dir)
			if err != nil || len(entries) != 1 {
				t.Fatalf("duplicate/temporary files remain: %v error=%v", entries, err)
			}
		})
	}
}

func TestFileUploadTemporaryIsPrivateBeforePlaintext(t *testing.T) {
	for _, container := range []bool{false, true} {
		t.Run(fmt.Sprintf("container=%t", container), func(t *testing.T) {
			s, dir, _ := uploadTestServer(t, container, 1024, 1024)
			control := filepath.Join(dir, "default-mode")
			if err := os.WriteFile(control, nil, 0666); err != nil {
				t.Fatal(err)
			}
			info, err := os.Stat(control)
			if err != nil {
				t.Fatal(err)
			}
			temporary := filepath.Join(dir, "unpublished")
			mode, err := s.prepareUploadTemporary(context.Background(), "0123456789ab", "", dir, temporary)
			if err != nil {
				t.Fatal(err)
			}
			staged, err := os.Stat(temporary)
			if err != nil || staged.Mode().Perm() != 0600 || staged.Size() != 0 {
				t.Fatalf("unsafe empty staging: %v %v", staged, err)
			}
			if mode != info.Mode().Perm() {
				t.Fatalf("lost process default: %o != %o", mode, info.Mode().Perm())
			}
		})
	}
}

func TestFileUploadProtectsTemporaryDuringRealWrite(t *testing.T) {
	s, _, cookie := uploadTestServer(t, true, 1024, 1024)
	observed := filepath.Join(t.TempDir(), "mode")
	t.Setenv("SAM_UPLOAD_TEST_MODE", observed)
	script, err := os.ReadFile(dockerBinaryPath)
	if err != nil {
		t.Fatal(err)
	}
	prefix := `if [ "$1" = tee ] && [ -f "$3" ]; then stat -c '%a' -- "$3" > "$SAM_UPLOAD_TEST_MODE"; fi
`
	script = []byte(strings.Replace(string(script), "exec \"$@\"", prefix+"exec \"$@\"", 1))
	if err := os.WriteFile(dockerBinaryPath, script, 0700); err != nil {
		t.Fatal(err)
	}
	if rec := sendSyntheticUpload(t, s, cookie, 64); rec.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
	mode, err := os.ReadFile(observed)
	if err != nil || strings.TrimSpace(string(mode)) != "600" {
		t.Fatalf("plaintext staging was exposed: %q %v", mode, err)
	}
}

func TestFileUploadReplacesSymlinkWithRestrictivePermissions(t *testing.T) {
	for _, container := range []bool{false, true} {
		t.Run(fmt.Sprintf("container=%t", container), func(t *testing.T) {
			s, dir, cookie := uploadTestServer(t, container, 1024, 1024)
			target := filepath.Join(dir, "prior-private-file")
			if err := os.WriteFile(target, []byte("prior private content"), 0600); err != nil {
				t.Fatal(err)
			}
			destination := filepath.Join(dir, "synthetic-0.bin")
			if err := os.Symlink(target, destination); err != nil {
				t.Fatal(err)
			}
			if rec := sendSyntheticUpload(t, s, cookie, 64); rec.Code != http.StatusOK {
				t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
			}
			info, err := os.Lstat(destination)
			if err != nil || !info.Mode().IsRegular() || info.Mode().Perm() != 0600 {
				t.Fatalf("unsafe replacement mode: %v %v", info, err)
			}
			old, err := os.ReadFile(target)
			if err != nil || string(old) != "prior private content" {
				t.Fatalf("symlink target changed: %q %v", old, err)
			}
		})
	}
}

func TestFileUploadReplacementPreservesPermissions(t *testing.T) {
	for _, container := range []bool{false, true} {
		for _, mode := range []os.FileMode{0600, 0755} {
			t.Run(fmt.Sprintf("container=%t/mode=%o", container, mode), func(t *testing.T) {
				s, dir, cookie := uploadTestServer(t, container, 1024, 1024)
				destination := filepath.Join(dir, "synthetic-0.bin")
				if err := os.WriteFile(destination, []byte("old complete file"), mode); err != nil {
					t.Fatal(err)
				}
				if err := os.Chmod(destination, mode); err != nil {
					t.Fatal(err)
				}
				rec := sendSyntheticUpload(t, s, cookie, 64)
				if rec.Code != http.StatusOK {
					t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
				}
				info, err := os.Stat(destination)
				if err != nil {
					t.Fatal(err)
				}
				if info.Mode().Perm() != mode {
					t.Fatalf("permissions changed: got %o want %o", info.Mode().Perm(), mode)
				}
			})
		}
	}
}

func TestFileUploadFailedWritePreservesExistingFile(t *testing.T) {
	s, dir, cookie := uploadTestServer(t, true, 1024, 2048)
	path := filepath.Join(dir, "synthetic-0.bin")
	if err := os.WriteFile(path, []byte("previous complete file"), 0o600); err != nil {
		t.Fatal(err)
	}
	commands := t.TempDir()
	if err := os.WriteFile(filepath.Join(commands, "tee"), []byte("#!/bin/sh\nhead -c 5 > \"$2\"\nexit 1\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", commands+string(os.PathListSeparator)+os.Getenv("PATH"))
	rec := sendSyntheticUpload(t, s, cookie, 64)
	if rec.Code == http.StatusOK {
		t.Fatal("failed write was accepted")
	}
	stored, err := os.ReadFile(path)
	if err != nil || string(stored) != "previous complete file" {
		t.Fatalf("partial write replaced existing file: %q, %v", stored, err)
	}
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) != 1 {
		t.Fatalf("partial files remain: %v, %v", entries, err)
	}
}

func TestFileUploadStreamEnforcesBothSizeLimits(t *testing.T) {
	for _, tc := range []struct {
		name              string
		sizes             []int64
		fileMax, batchMax int64
	}{
		{"file", []int64{16385}, 16384, 32768},
		{"batch", []int64{8192, 8192}, 16384, 12288},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, dir, cookie := uploadTestServer(t, false, tc.fileMax, tc.batchMax)
			rec := sendSyntheticUpload(t, s, cookie, tc.sizes...)
			if rec.Code != http.StatusRequestEntityTooLarge {
				t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
			}
			entries, _ := os.ReadDir(dir)
			for _, entry := range entries {
				if strings.Contains(entry.Name(), ".sam-upload-") {
					t.Fatalf("partial file remains: %s", entry.Name())
				}
			}
			if _, err := os.Stat(filepath.Join(dir, fmt.Sprintf("synthetic-%d.bin", len(tc.sizes)-1))); !os.IsNotExist(err) {
				t.Fatalf("rejected file exists: %v", err)
			}
		})
	}
}
