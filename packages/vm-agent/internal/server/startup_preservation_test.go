package server

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/auth"
	"github.com/workspace/vm-agent/internal/config"
)

type heldStartupUpload struct {
	reader           io.Reader
	reached, release chan struct{}
	once             sync.Once
}

func (b *heldStartupUpload) Read(p []byte) (int, error) {
	b.once.Do(func() { close(b.reached); <-b.release })
	return b.reader.Read(p)
}
func (*heldStartupUpload) Close() error { return nil }

func TestStartupFinalCaptureDrainsAndFencesRealMutationSurfaces(t *testing.T) {
	f, runtime, store, prepared, release := startupPreservationBarrierFixture(t)
	s := f.server
	conn := openStartupPreservationTerminal(t, s, runtime)
	readMsgOfType(t, conn, MessageTypeSession)
	if err := conn.WriteJSON(map[string]any{"type": "input", "data": map[string]string{"data": "printf 'terminal work survives' > terminal-edit.txt\n"}}); err != nil {
		t.Fatal(err)
	}
	waitUntil(t, func() bool {
		body, _ := os.ReadFile(filepath.Join(runtime.WorkspaceDir, "terminal-edit.txt"))
		return string(body) == "terminal work survives"
	}, "early terminal work")
	f.releaseHandshake()
	select {
	case <-f.received:
	case <-time.After(5 * time.Second):
		t.Fatal("real startup failure missing")
	}
	mux := http.NewServeMux()
	s.setupRoutes(mux)
	upload, uploadDone := startHeldStartupUpload(t, s, mux)
	select {
	case <-upload.reached:
	case response := <-uploadDone:
		t.Fatalf("upload rejected before real read: %d %s", response.Code, response.Body.String())
	case <-time.After(5 * time.Second):
		t.Fatal("upload did not reach read barrier")
	}
	captured := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		captured <- nodeManagementPOST(t, s, s.handleHibernateAgentSession, "workspace-1", "agent-1", "/workspaces/workspace-1/agent-sessions/agent-1/hibernate", map[string]any{"chatSessionId": "chat-1", "runtime": "cf-container", "agentType": "openai-codex", "freshHarnessExpected": true})
	}()
	waitUntil(t, func() bool {
		s.startupPreservation.mu.Lock()
		defer s.startupPreservation.mu.Unlock()
		return s.startupPreservation.held
	}, "capture admission closed")
	select {
	case <-prepared:
		t.Fatal("capture crossed an undrained upload")
	default:
	}
	close(upload.release)
	uploadResponse := <-uploadDone
	if uploadResponse.Code >= 200 && uploadResponse.Code < 300 {
		t.Fatalf("cancelled upload succeeded: %s", uploadResponse.Body.String())
	}
	select {
	case <-prepared:
	case <-time.After(5 * time.Second):
		t.Fatal("capture did not drain writers")
	}
	assertStartupLateMutationsRejected(t, s, mux)
	_ = conn.WriteJSON(map[string]any{"type": "input", "data": map[string]string{"data": "printf unsafe > late-terminal.txt\n"}})
	if runtime.PTY.SessionCount() != 0 {
		t.Fatal("existing terminal survived final capture fence")
	}
	close(release)
	result := <-captured
	if result.Code != http.StatusOK {
		t.Fatalf("capture=%d %s", result.Code, result.Body.String())
	}
	store.mu.Lock()
	manifest := store.manifest
	store.mu.Unlock()
	if manifest.WorkspaceMutationFenceID == "" {
		t.Fatal("complete snapshot omitted held mutation proof")
	}
	verify := nodeManagementPOST(t, s, s.handleVerifyStartupPreservationFence, "workspace-1", "agent-1", "/workspaces/workspace-1/agent-sessions/agent-1/preservation-fence/verify", map[string]any{"mutationFenceId": manifest.WorkspaceMutationFenceID, "snapshotGeneration": "startup-generation"})
	if verify.Code != 200 {
		t.Fatalf("held proof=%d %s", verify.Code, verify.Body.String())
	}
	wrong := nodeManagementPOST(t, s, s.handleVerifyStartupPreservationFence, "workspace-1", "agent-1", "/workspaces/workspace-1/agent-sessions/agent-1/preservation-fence/verify", map[string]any{"mutationFenceId": manifest.WorkspaceMutationFenceID, "snapshotGeneration": "superseded-generation"})
	if wrong.Code != http.StatusConflict {
		t.Fatal("stale snapshot generation retained stop authority")
	}
	for _, name := range []string{"late-terminal.txt", "inflight.txt"} {
		if _, err := os.Stat(filepath.Join(runtime.WorkspaceDir, name)); !os.IsNotExist(err) {
			t.Fatalf("late write survived: %s %v", name, err)
		}
	}
	assertStartupPreservedFile(t, filepath.Join(runtime.WorkspaceDir, "terminal-edit.txt"), "terminal work survives")
	remote, err := exec.Command("git", "-C", runtime.WorkspaceDir, "remote", "get-url", "origin").Output()
	if err != nil {
		t.Fatal(err)
	}
	destination := cloneSnapshotRemote(t, strings.TrimSpace(string(remote)))
	isolateStartupSnapshotHome(t, t.TempDir())
	restored := restoreStartupSnapshot(t, f, destination)
	if restored["status"] != "restored" {
		t.Fatalf("fenced capture did not restore fresh harness: %#v", restored)
	}
	assertStartupPreservedFile(t, filepath.Join(destination, "terminal-edit.txt"), "terminal work survives")
}

func startupPreservationBarrierFixture(t *testing.T) (*instantStartupFixture, *WorkspaceRuntime, *startupSnapshotStore, chan struct{}, chan struct{}) {
	t.Helper()
	repo, _ := initSnapshotRemoteRepo(t)
	isolateStartupSnapshotHome(t, t.TempDir())
	store := &startupSnapshotStore{artifacts: make(map[string][]byte)}
	prepared, release := make(chan struct{}), make(chan struct{})
	extra := func(w http.ResponseWriter, r *http.Request) bool {
		if strings.HasSuffix(r.URL.Path, "/session-snapshot/prepare") {
			close(prepared)
			<-release
		}
		return store.serve(w, r)
	}
	f := newInstantStartupFixture(t, instantStartupScenario{mode: config.TaskModeConversation, freshWorkspace: true, terminalDuringHandshake: true, handleExtra: extra})
	f.prepareSession(t, instantStartupScenario{})
	t.Cleanup(func() {
		select {
		case <-release:
		default:
			close(release)
		}
	})

	s := f.server
	runtime := s.workspaces["workspace-1"]
	runtime.WorkspaceDir, runtime.ContainerWorkDir = repo, repo
	runtime.ProjectID, runtime.ChatSessionID = "project-1", "chat-1"
	s.config.WorkspaceDir, s.config.ContainerWorkDir = repo, repo
	response := nodeManagementPOST(t, s, s.handleStartAgentSession, "workspace-1", "agent-1", "/workspaces/workspace-1/agent-sessions/agent-1/start", map[string]any{"agentType": "openai-codex", "initialPrompt": "hello", "projectId": "project-1", "taskId": "task-1", "taskMode": config.TaskModeConversation, "settingsResolved": true, "freshWorkspace": true})
	if response.Code != http.StatusAccepted {
		t.Fatalf("start=%d %s", response.Code, response.Body.String())
	}
	select {
	case <-f.handshakeReached:
	case <-time.After(5 * time.Second):
		t.Fatal("ACP barrier missing")
	}
	return f, runtime, store, prepared, release
}

func startHeldStartupUpload(t *testing.T, s *Server, mux http.Handler) (*heldStartupUpload, chan *httptest.ResponseRecorder) {
	t.Helper()
	var payload bytes.Buffer
	form := multipart.NewWriter(&payload)
	_ = form.WriteField("destination", ".")
	part, _ := form.CreateFormFile("files", "inflight.txt")
	_, _ = io.WriteString(part, "late upload")
	_ = form.Close()
	body := &heldStartupUpload{reader: bytes.NewReader(payload.Bytes()), reached: make(chan struct{}), release: make(chan struct{})}
	t.Cleanup(func() {
		select {
		case <-body.release:
		default:
			close(body.release)
		}
	})
	s.config.FileUploadTimeout = time.Second * 5
	s.config.FileUploadMaxBytes = 1024
	s.config.FileUploadBatchMaxBytes = 1024
	request := httptest.NewRequest(http.MethodPost, "/workspaces/workspace-1/files/upload", body)
	session, err := s.sessionManager.CreateSession(&auth.Claims{Workspace: "workspace-1"})
	if err != nil {
		t.Fatal(err)
	}
	request.AddCookie(&http.Cookie{Name: "session", Value: session.ID})
	request.Header.Set("Content-Type", form.FormDataContentType())
	request.Header.Set("Authorization", "Bearer "+signWorkspaceCreateNodeToken(t, nodeTestKeys[s], "node-test", "workspace-1"))
	request.Header.Set("X-SAM-Node-Id", "node-test")
	request.Header.Set("X-SAM-Workspace-Id", "workspace-1")
	done := make(chan *httptest.ResponseRecorder, 1)
	go func() { rec := httptest.NewRecorder(); mux.ServeHTTP(rec, request); done <- rec }()
	return body, done
}
func assertStartupLateMutationsRejected(t *testing.T, s *Server, mux http.Handler) {
	t.Helper()
	for _, route := range []string{"POST /workspaces/workspace-1/files/upload", "POST /workspaces/workspace-1/agent-sessions", "POST /workspaces/workspace-1/agent-sessions/agent-1/start", "GET /terminal/ws", "GET /terminal/ws/multi", "GET /agent/ws", "POST /workspaces/workspace-1/worktrees", "GET /workspaces/workspace-1/ports/8080/hibernate"} {
		method, path, _ := strings.Cut(route, " ")
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest(method, path, nil))
		if rec.Code != http.StatusConflict {
			t.Fatalf("late %s=%d", route, rec.Code)
		}
	}
}

func TestStartupPreservationRefusesRealSurvivingProcess(t *testing.T) {
	process := exec.Command("/bin/sh", "-c", "exec sleep 30")
	if err := process.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = process.Process.Kill(); _ = process.Wait() }()
	root := t.TempDir()
	pid := process.Process.Pid
	if err := os.Symlink(filepath.Join("/proc", strconv.Itoa(pid)), filepath.Join(root, strconv.Itoa(pid))); err != nil {
		t.Fatal(err)
	}
	if err := verifyPreservationProcessInventory(context.Background(), root, os.Getpid()); err == nil {
		t.Fatal("live detached writer was treated as quiesced")
	}
	if err := process.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	_ = process.Wait()
	if err := verifyPreservationProcessInventory(context.Background(), root, os.Getpid()); err != nil {
		t.Fatal(fmt.Errorf("exited process should not block: %w", err))
	}
}

func TestStartupFinalCaptureRefusesDetachedTerminalWriter(t *testing.T) {
	if _, err := exec.LookPath("setsid"); err != nil {
		t.Skip("setsid unavailable")
	}
	f, runtime, store, _, release := startupPreservationBarrierFixture(t)
	conn := openStartupPreservationTerminal(t, f.server, runtime)
	readMsgOfType(t, conn, MessageTypeSession)
	if err := conn.WriteJSON(map[string]any{"type": "input", "data": map[string]string{"data": "setsid /bin/sh -c 'echo $$ > detached.pid; exec sleep 30' </dev/null >/dev/null 2>&1 &\n"}}); err != nil {
		t.Fatal(err)
	}
	var pid int
	waitUntil(t, func() bool {
		body, _ := os.ReadFile(filepath.Join(runtime.WorkspaceDir, "detached.pid"))
		pid, _ = strconv.Atoi(strings.TrimSpace(string(body)))
		return pid > 0
	}, "detached terminal child")
	t.Cleanup(func() { _ = syscall.Kill(-pid, syscall.SIGKILL) })
	_ = conn.Close()
	waitUntil(t, func() bool { return runtime.PTY.SessionCount() == 0 }, "terminal closes independently of detached writer")
	f.releaseHandshake()
	select {
	case <-f.received:
	case <-time.After(5 * time.Second):
		t.Fatal("startup failure missing")
	}
	root := t.TempDir()
	if err := os.Symlink(filepath.Join("/proc", strconv.Itoa(pid)), filepath.Join(root, strconv.Itoa(pid))); err != nil {
		t.Fatal(err)
	}
	// This test shares the runner namespace. Preserve the production /proc reader,
	// exposing the real detached child that PID 1 would see in its own namespace.
	f.server.startupPreservationProcessCheck = func(ctx context.Context) error { return verifyPreservationProcessInventory(ctx, root, os.Getpid()) }
	response := nodeManagementPOST(t, f.server, f.server.handleHibernateAgentSession, "workspace-1", "agent-1", "/workspaces/workspace-1/agent-sessions/agent-1/hibernate", map[string]any{"chatSessionId": "chat-1", "runtime": "cf-container", "agentType": "openai-codex", "freshHarnessExpected": true})
	if response.Code == http.StatusOK {
		t.Fatal("surviving detached process authorized release")
	}
	store.mu.Lock()
	manifest := store.manifest
	store.mu.Unlock()
	if manifest.WorkspaceMutationFenceID != "" {
		t.Fatal("unknown writer produced a completed mutation proof")
	}
	f.server.startupPreservation.mu.Lock()
	held := f.server.startupPreservation.held
	f.server.startupPreservation.mu.Unlock()
	if !held {
		t.Fatal("failed quiescence reopened mutation admission")
	}
	// An exact capture retry needs no gate reset once the unknown writer exits.
	if err := syscall.Kill(-pid, syscall.SIGKILL); err != nil {
		t.Fatal(err)
	}
	waitUntil(t, func() bool { return verifyPreservationProcessInventory(context.Background(), root, os.Getpid()) == nil }, "unknown writer exits")
	close(release)
	retry := nodeManagementPOST(t, f.server, f.server.handleHibernateAgentSession, "workspace-1", "agent-1", "/workspaces/workspace-1/agent-sessions/agent-1/hibernate", map[string]any{"chatSessionId": "chat-1", "runtime": "cf-container", "agentType": "openai-codex", "freshHarnessExpected": true})
	if retry.Code != http.StatusOK {
		t.Fatalf("exact held-fence capture retry=%d %s", retry.Code, retry.Body.String())
	}
	store.mu.Lock()
	proof := store.manifest.WorkspaceMutationFenceID
	store.mu.Unlock()
	if proof == "" {
		t.Fatal("quiescent retry did not retain a held mutation proof")
	}
}
