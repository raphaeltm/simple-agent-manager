package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/config"
)

// Regression tests for the 2026-12-09 production sleep failures (task
// 2026-12-10-session-sleep-failure-causes): a HOME link/socket/FIFO kept a chat awake,
// large HOME uploads timed out on the 10s control-plane response-header timeout, failed
// captures were traced as successes, and the presigned R2 URL was stored in the manifest.

const signedQuerySecret = "deadbeefcafef00dsignature"

type sleepCauseCallbackRecorder struct {
	mu          sync.Mutex
	completions []snapshotManifest
	timings     []map[string]interface{}
	failures    []string
	progress    []string
	timingSeen  chan struct{}
}

func (r *sleepCauseCallbackRecorder) lastTiming(t *testing.T) map[string]interface{} {
	t.Helper()
	select {
	case <-r.timingSeen:
	case <-time.After(5 * time.Second):
		t.Fatal("lifecycle timing summary was never posted")
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.timings[len(r.timings)-1]
}

func (r *sleepCauseCallbackRecorder) onlyCompletion(t *testing.T) snapshotManifest {
	t.Helper()
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(r.completions) != 1 {
		t.Fatalf("completions = %d, want 1", len(r.completions))
	}
	return r.completions[0]
}

// serveSnapshotControlPlane answers every snapshot callback. When directUploadURL is set,
// prepare advertises direct uploads and authorization hands out that (presigned-looking) URL.
func serveSleepCauseControlPlane(t *testing.T, directUploadURL func(artifact string) string) (*httptest.Server, *sleepCauseCallbackRecorder) {
	t.Helper()
	recorder := &sleepCauseCallbackRecorder{timingSeen: make(chan struct{}, 4)}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		switch {
		case strings.HasSuffix(r.URL.Path, "/session-snapshot/prepare"):
			direct := ""
			if directUploadURL != nil {
				direct = `,"directUpload":{"home":"/api/workspaces/ws-1/session-snapshot/artifacts/home/upload-url","wip":"/api/workspaces/ws-1/session-snapshot/artifacts/wip/upload-url"}`
			}
			_, _ = fmt.Fprintf(w, `{"generation":"01GENERATION","config":{"totalBudgetBytes":67108864,"entryThresholdBytes":1048576,"transferIdleTimeoutMs":30000,"jsonBodyMaxBytes":262144},"upload":{"home":"/upload/home","wip":"/upload/wip"}%s}`, direct)
		case strings.HasSuffix(r.URL.Path, "/upload-url"):
			artifact := "wip.bundle"
			if strings.Contains(r.URL.Path, "/artifacts/home/") {
				artifact = "home.tar"
			}
			_ = json.NewEncoder(w).Encode(map[string]string{"uploadUrl": directUploadURL(artifact)})
		case strings.HasPrefix(r.URL.Path, "/upload/"):
			w.WriteHeader(http.StatusNoContent)
		case strings.HasSuffix(r.URL.Path, "/session-snapshot/complete"):
			var completion struct {
				Manifest snapshotManifest `json:"manifest"`
			}
			if err := json.Unmarshal(body, &completion); err != nil {
				t.Errorf("decode completion: %v", err)
			}
			recorder.mu.Lock()
			recorder.completions = append(recorder.completions, completion.Manifest)
			recorder.mu.Unlock()
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case strings.HasSuffix(r.URL.Path, "/session-snapshot/failure"):
			recorder.mu.Lock()
			recorder.failures = append(recorder.failures, string(body))
			recorder.mu.Unlock()
			w.WriteHeader(http.StatusNoContent)
		case strings.HasSuffix(r.URL.Path, "/session-snapshot/progress"):
			var progress struct {
				Step string `json:"step"`
			}
			_ = json.Unmarshal(body, &progress)
			recorder.mu.Lock()
			recorder.progress = append(recorder.progress, progress.Step)
			recorder.mu.Unlock()
			w.WriteHeader(http.StatusNoContent)
		case strings.HasSuffix(r.URL.Path, "/lifecycle-timings"):
			var payload map[string]interface{}
			_ = json.Unmarshal(body, &payload)
			recorder.mu.Lock()
			recorder.timings = append(recorder.timings, payload)
			recorder.mu.Unlock()
			recorder.timingSeen <- struct{}{}
			_, _ = w.Write([]byte(`{"accepted":true}`))
		default:
			w.WriteHeader(http.StatusNoContent)
		}
	}))
	t.Cleanup(server.Close)
	return server, recorder
}

// shortTempDir keeps unix socket paths under the 108-byte sun_path limit.
func shortSnapshotTempDir(t *testing.T) string {
	t.Helper()
	dir, err := os.MkdirTemp("", "h")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	return dir
}

func writeNestedHomeFile(t *testing.T, home, rel, content string) {
	t.Helper()
	path := filepath.Join(home, rel)
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}

// writeHomeWithRuntimeEntries reproduces the production HOME: Chromium's PulseAudio runtime
// link (dangling, pointing outside HOME), a FIFO and a listening unix socket, next to a
// harness file that must be captured.
func writeHomeWithRuntimeEntries(t *testing.T) string {
	t.Helper()
	home := shortSnapshotTempDir(t)
	writeNestedHomeFile(t, home, ".codex/sessions/rollout.jsonl", "conversation\n")
	pulseDir := filepath.Join(home, ".config", "pulse")
	if err := os.MkdirAll(pulseDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("/tmp/pulse-gone-abc123", filepath.Join(pulseDir, "ce960fee8a1f471facc0c2387d33d865-runtime")); err != nil {
		t.Fatal(err)
	}
	if err := syscall.Mkfifo(filepath.Join(home, "agent.fifo"), 0o600); err != nil {
		t.Fatal(err)
	}
	listener, err := net.Listen("unix", filepath.Join(home, "agent.sock"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	return home
}

func TestHibernateOmitsHomeLinksSocketsAndFIFOsWithoutDegrading(t *testing.T) {
	for _, runtimeCase := range []struct {
		name      string
		container bool
	}{{name: "standalone"}, {name: "container", container: true}} {
		t.Run(runtimeCase.name, func(t *testing.T) {
			repo, _, _ := initSnapshotRemoteRepoWithHistory(t, 4096)
			writeLocalTaskWork(t, repo, "sam/runtime-entries")
			t.Setenv("HOME", writeHomeWithRuntimeEntries(t))
			controlPlane, recorder := serveSleepCauseControlPlane(t, nil)

			s := &Server{config: &config.Config{Role: config.RoleStandalone, ControlPlaneURL: controlPlane.URL}}
			input := &sessionSnapshotHandlerInput{
				workspaceID: "ws-1", sessionID: "agent-1", chatSessionID: "chat-1", runtimeName: "vm",
				runtime:       &WorkspaceRuntime{ID: "ws-1", WorkspaceDir: repo},
				callbackToken: "token", agentType: "openai-codex", acpSessionID: "acp-1",
			}
			if runtimeCase.container {
				input.runtime.WorkspaceDir = t.TempDir()
				input.containerTarget = &containerSnapshotTarget{workDir: repo}
			}
			if _, err := s.hibernateSessionSnapshot(context.Background(), input); err != nil {
				t.Fatalf("capture failed: %v", err)
			}

			manifest := recorder.onlyCompletion(t)
			if manifest.Status != "available" || manifest.Degradation != "none" || len(manifest.Skipped) != 0 {
				t.Fatalf("manifest = %s/%s skipped %#v, want a complete snapshot", manifest.Status, manifest.Degradation, manifest.Skipped)
			}
			kinds := map[string]string{}
			for _, entry := range manifest.Omitted {
				kinds[entry.Path] = entry.Kind
			}
			want := map[string]string{
				"~/.config/pulse/ce960fee8a1f471facc0c2387d33d865-runtime": snapshotOmittedKindSymlink,
				"~/agent.fifo": snapshotOmittedKindFIFO,
				"~/agent.sock": snapshotOmittedKindSocket,
			}
			if manifest.OmittedCount != len(want) || len(kinds) != len(want) {
				t.Fatalf("omitted = %#v (count %d), want %#v", manifest.Omitted, manifest.OmittedCount, want)
			}
			for path, kind := range want {
				if kinds[path] != kind {
					t.Fatalf("omitted %q kind = %q, want %q (all: %#v)", path, kinds[path], kind, manifest.Omitted)
				}
			}
			// Liveness: the real HOME and WIP artifacts were captured.
			if manifest.Artifacts["home"].SizeBytes == 0 || manifest.Artifacts["wip"].SizeBytes == 0 {
				t.Fatalf("artifacts = %#v, want home and wip", manifest.Artifacts)
			}
			if timing := recorder.lastTiming(t); timing["outcome"] != "success" || timing["operation"] != "sleep" {
				t.Fatalf("trace = %#v, want a successful sleep", timing)
			}
		})
	}
}

// Conversation state over the entry threshold is real data loss and must still degrade the snapshot.
func TestHibernateStillDegradesForOversizedHarnessFilesNextToOmittedEntries(t *testing.T) {
	repo, _, _ := initSnapshotRemoteRepoWithHistory(t, 4096)
	writeLocalTaskWork(t, repo, "sam/oversized")
	home := writeHomeWithRuntimeEntries(t)
	writeNestedHomeFile(t, home, ".codex/big.bin", strings.Repeat("x", 2*1024*1024))
	t.Setenv("HOME", home)
	controlPlane, recorder := serveSleepCauseControlPlane(t, nil)
	s := &Server{config: &config.Config{Role: config.RoleStandalone, ControlPlaneURL: controlPlane.URL}}
	if _, err := s.hibernateSessionSnapshot(context.Background(), &sessionSnapshotHandlerInput{
		workspaceID: "ws-1", sessionID: "agent-1", chatSessionID: "chat-1", runtimeName: "vm",
		runtime: &WorkspaceRuntime{ID: "ws-1", WorkspaceDir: repo}, callbackToken: "token",
		agentType: "openai-codex", acpSessionID: "acp-1", purpose: snapshotPurposeCheckpoint,
	}); err != nil {
		t.Fatal(err)
	}
	manifest := recorder.onlyCompletion(t)
	if manifest.Status != "degraded" || manifest.Degradation != "entries-skipped" || manifest.OmittedCount != 3 {
		t.Fatalf("manifest = %s/%s omitted %d, want degraded entries-skipped with 3 omitted", manifest.Status, manifest.Degradation, manifest.OmittedCount)
	}
	timing := recorder.lastTiming(t)
	if timing["operation"] != "checkpoint" || timing["outcome"] != "degraded" {
		t.Fatalf("trace = %#v, want a degraded checkpoint", timing)
	}
	if tail, _ := timing["errorTail"].(string); !strings.Contains(tail, "entries-skipped") || !strings.Contains(tail, "big.bin") {
		t.Fatalf("degraded trace tail = %q, want the degradation and the skipped file", tail)
	}
}

// An R2 PUT whose response headers arrive after the configured timeout: the production
// failure, with a presigned URL in the transport error.
func TestHibernateUploadTimeoutIsTracedDegradedWithoutTheSignedURL(t *testing.T) {
	repo, _, _ := initSnapshotRemoteRepoWithHistory(t, 4096)
	writeLocalTaskWork(t, repo, "sam/upload-timeout")
	home := shortSnapshotTempDir(t)
	writeNestedHomeFile(t, home, ".codex/sessions/rollout.jsonl", "conversation\n")
	t.Setenv("HOME", home)

	release := make(chan struct{})
	t.Cleanup(func() { close(release) })
	objectStore := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		if strings.Contains(r.URL.Path, "/home.tar") {
			select {
			case <-release:
			case <-r.Context().Done():
			}
		}
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(objectStore.Close)
	controlPlane, recorder := serveSleepCauseControlPlane(t, func(artifact string) string {
		return objectStore.URL + "/session-snapshots/chat-1/01GENERATION/" + artifact +
			"?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=abbbaadf06e8684c%2F20261209%2Fauto%2Fs3&X-Amz-Signature=" + signedQuerySecret
	})

	s := &Server{config: &config.Config{
		Role: config.RoleStandalone, ControlPlaneURL: controlPlane.URL,
		SessionSnapshotUploadResponseHeaderTimeout: 200 * time.Millisecond,
	}}
	if _, err := s.hibernateSessionSnapshot(context.Background(), &sessionSnapshotHandlerInput{
		workspaceID: "ws-1", sessionID: "agent-1", chatSessionID: "chat-1", runtimeName: "vm",
		runtime: &WorkspaceRuntime{ID: "ws-1", WorkspaceDir: repo}, callbackToken: "token",
		agentType: "openai-codex", acpSessionID: "acp-1", purpose: snapshotPurposeSleep,
	}); err != nil {
		t.Fatal(err)
	}

	manifest := recorder.onlyCompletion(t)
	if manifest.Degradation != "home-skipped" {
		t.Fatalf("degradation = %s skipped %#v, want home-skipped", manifest.Degradation, manifest.Skipped)
	}
	encoded, _ := json.Marshal(manifest)
	timing := recorder.lastTiming(t)
	encodedTiming, _ := json.Marshal(timing)
	for name, text := range map[string]string{"manifest": string(encoded), "trace": string(encodedTiming)} {
		if strings.Contains(text, signedQuerySecret) || strings.Contains(text, "X-Amz-Credential") || strings.Contains(text, "X-Amz-Signature") {
			t.Fatalf("%s stores the signed URL: %s", name, text)
		}
	}
	if !strings.Contains(string(encoded), "timeout awaiting response headers") || !strings.Contains(string(encoded), "/home.tar?[REDACTED]") {
		t.Fatalf("manifest lost the diagnostic it needs: %s", encoded)
	}
	if timing["operation"] != "sleep" || timing["outcome"] != "degraded" || timing["failedPhase"] != "home_upload" {
		t.Fatalf("trace = %#v, want a degraded sleep that failed at home_upload", timing)
	}
	if tail, _ := timing["errorTail"].(string); !strings.Contains(tail, "home-skipped") || !strings.Contains(tail, "timeout awaiting response headers") {
		t.Fatalf("trace tail = %q, want the degradation and its reason", tail)
	}
}

// The upload client must use SESSION_SNAPSHOT_UPLOAD_RESPONSE_HEADER_TIMEOUT, not the 10s
// control-plane transport, and must keep reporting progress while it waits.
func TestSnapshotArtifactUploadWaitsForSlowObjectStoreAndReportsProgress(t *testing.T) {
	const headerDelay = 400 * time.Millisecond
	objectStore := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		time.Sleep(headerDelay)
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(objectStore.Close)
	controlPlane, recorder := serveSleepCauseControlPlane(t, func(string) string { return objectStore.URL + "/home.tar?X-Amz-Signature=" + signedQuerySecret })
	file := filepath.Join(t.TempDir(), "home.tar")
	if err := os.WriteFile(file, bytes.Repeat([]byte("a"), 4096), 0o600); err != nil {
		t.Fatal(err)
	}

	upload := func(headerTimeout time.Duration) error {
		s := &Server{config: &config.Config{
			ControlPlaneURL: controlPlane.URL, SessionSnapshotUploadResponseHeaderTimeout: headerTimeout,
			SessionSnapshotProgressReportInterval: 50 * time.Millisecond,
		}}
		capture := &snapshotArtifactCapture{
			server: s, token: "token", idleTimeout: 10 * time.Second,
			progress: newSnapshotProgressReporter(s, "ws-1", "chat-1", "01GENERATION", "token"),
		}
		_, _, err := capture.uploadArtifact(context.Background(), "/upload/home", "/api/workspaces/ws-1/session-snapshot/artifacts/home/upload-url", file, "home-uploading")
		return err
	}

	if err := upload(2 * time.Second); err != nil {
		t.Fatalf("upload with a 2s header timeout failed against a %s object store: %v", headerDelay, err)
	}
	recorder.mu.Lock()
	heartbeats := 0
	for _, step := range recorder.progress {
		if step == "home-uploading" {
			heartbeats++
		}
	}
	recorder.mu.Unlock()
	if heartbeats < 2 {
		t.Fatalf("progress heartbeats during upload = %d (%v), want at least 2", heartbeats, recorder.progress)
	}

	err := upload(100 * time.Millisecond)
	if err == nil || !strings.Contains(err.Error(), "timeout awaiting response headers") {
		t.Fatalf("upload with a 100ms header timeout = %v, want a response-header timeout", err)
	}
	if strings.Contains(err.Error(), signedQuerySecret) {
		t.Fatalf("upload error leaks the signed URL: %v", err)
	}
}

func TestHibernateHandlerParsesCapturePurpose(t *testing.T) {
	for _, testCase := range []struct {
		body          string
		wantPurpose   string
		wantOperation string
	}{
		{body: `{"chatSessionId":"chat-1","runtime":"vm","background":true,"purpose":"checkpoint"}`, wantPurpose: "checkpoint", wantOperation: "checkpoint"},
		{body: `{"chatSessionId":"chat-1","runtime":"vm","background":true,"purpose":"sleep"}`, wantPurpose: "sleep", wantOperation: "sleep"},
		// An older control plane sends no purpose: keep the previous "sleep" label.
		{body: `{"chatSessionId":"chat-1","runtime":"vm","background":true}`, wantPurpose: "", wantOperation: "sleep"},
	} {
		validator, key := newWorkspaceCreateJWTValidator(t, "node-1")
		received := make(chan *sessionSnapshotHandlerInput, 1)
		s := &Server{
			config:       &config.Config{NodeID: "node-1", SessionSnapshotOperationTimeout: time.Second},
			jwtValidator: validator,
			workspaces:   map[string]*WorkspaceRuntime{"workspace-1": {ID: "workspace-1", CallbackToken: "workspace-callback-token"}},
			sessionSnapshotRunner: func(_ context.Context, input *sessionSnapshotHandlerInput) (map[string]interface{}, error) {
				received <- input
				return map[string]interface{}{"status": "available"}, nil
			},
		}
		token := signWorkspaceCreateNodeToken(t, key, "node-1", "workspace-1")
		req := httptest.NewRequest(http.MethodPost, "/workspaces/workspace-1/agent-sessions/agent-1/hibernate", bytes.NewBufferString(testCase.body))
		req.SetPathValue("workspaceId", "workspace-1")
		req.SetPathValue("sessionId", "agent-1")
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("X-SAM-Node-Id", "node-1")
		req.Header.Set("X-SAM-Workspace-Id", "workspace-1")
		recorder := httptest.NewRecorder()
		s.handleHibernateAgentSession(recorder, req)
		if recorder.Code != http.StatusAccepted {
			t.Fatalf("status = %d: %s", recorder.Code, recorder.Body.String())
		}
		select {
		case input := <-received:
			if input.purpose != testCase.wantPurpose || snapshotTraceOperation(input.purpose) != testCase.wantOperation {
				t.Fatalf("body %s: purpose %q operation %q, want %q/%q", testCase.body, input.purpose, snapshotTraceOperation(input.purpose), testCase.wantPurpose, testCase.wantOperation)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("capture never started")
		}
	}
}

func TestSanitizeSnapshotDiagnosticStripsSignedQueryFromRealTransportError(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	address := listener.Addr().String()
	_ = listener.Close()
	signed := "http://" + address + "/session-snapshots/chat/gen/home.tar?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKID%2F20261209&X-Amz-Date=20261209T200534Z&X-Amz-Signature=" + signedQuerySecret
	req, _ := http.NewRequest(http.MethodPut, signed, strings.NewReader("x"))
	_, transportErr := http.DefaultClient.Do(req)
	var urlErr interface{ Unwrap() error }
	if transportErr == nil || !errors.As(transportErr, &urlErr) || !strings.Contains(transportErr.Error(), signedQuerySecret) {
		t.Fatalf("precondition: expected a *url.Error embedding the signed URL, got %v", transportErr)
	}

	got := sanitizeSnapshotDiagnostic(transportErr.Error())
	if strings.Contains(got, signedQuerySecret) || strings.Contains(got, "X-Amz-") {
		t.Fatalf("sanitized diagnostic still carries the signed query: %s", got)
	}
	if !strings.Contains(got, "http://"+address+"/session-snapshots/chat/gen/home.tar?[REDACTED]") {
		t.Fatalf("sanitized diagnostic lost the object path: %s", got)
	}
	// Restore failures go through the same sanitizer before they are reported.
	if restore := (&Server{}).snapshotRestoreDiagnostic(transportErr.Error()); strings.Contains(restore, signedQuerySecret) {
		t.Fatalf("restore diagnostic leaks the signed URL: %s", restore)
	}
}

// Defense in depth: any skipped reason that reaches the manifest, from any producer, loses
// its URL query before /complete (the upload path already sanitizes its own errors).
func TestSanitizeSnapshotManifestDiagnosticsCoversEveryFreeTextField(t *testing.T) {
	manifest := snapshotManifest{
		Skipped: []snapshotSkippedEntry{{Path: "/workspaces/repo", Reason: `Put "https://acct.r2.cloudflarestorage.com/s/wip.bundle?X-Amz-Signature=` + signedQuerySecret + `": EOF`}},
		Omitted: []snapshotOmittedEntry{{Path: "~/link?token=" + signedQuerySecret, Kind: snapshotOmittedKindSymlink}},
	}
	sanitizeSnapshotManifestDiagnostics(&manifest)
	encoded, _ := json.Marshal(manifest)
	if strings.Contains(string(encoded), signedQuerySecret) {
		t.Fatalf("manifest still carries a secret: %s", encoded)
	}
	if !strings.Contains(manifest.Skipped[0].Reason, "https://acct.r2.cloudflarestorage.com/s/wip.bundle?[REDACTED]") {
		t.Fatalf("reason lost its object path: %s", manifest.Skipped[0].Reason)
	}
}

// A link whose target holds data outside the snapshot is real data loss: the walk does not
// follow links, so the snapshot must still degrade. A link inside HOME loses nothing.
func TestHibernateDegradesForLinksToOutsideDataInBothRuntimes(t *testing.T) {
	for _, container := range []bool{false, true} {
		name := "standalone"
		if container {
			name = "container"
		}
		t.Run(name, func(t *testing.T) {
			repo, _, _ := initSnapshotRemoteRepoWithHistory(t, 4096)
			writeLocalTaskWork(t, repo, "sam/outside-link")
			home := writeHomeWithRuntimeEntries(t)
			// Not under /tmp: /tmp is a runtime location whose links are omitted.
			outside, err := os.MkdirTemp(".", "outside-data-")
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = os.RemoveAll(outside) })
			if outside, err = filepath.Abs(outside); err != nil {
				t.Fatal(err)
			}
			writeNestedHomeFile(t, outside, "session.jsonl", "harness state kept elsewhere\n")
			if err := os.Symlink(outside, filepath.Join(home, ".claude")); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(".codex/sessions/rollout.jsonl", filepath.Join(home, "latest-rollout")); err != nil {
				t.Fatal(err)
			}
			t.Setenv("HOME", home)
			controlPlane, recorder := serveSleepCauseControlPlane(t, nil)
			s := &Server{config: &config.Config{Role: config.RoleStandalone, ControlPlaneURL: controlPlane.URL}}
			input := &sessionSnapshotHandlerInput{
				workspaceID: "ws-1", sessionID: "agent-1", chatSessionID: "chat-1", runtimeName: "vm",
				runtime: &WorkspaceRuntime{ID: "ws-1", WorkspaceDir: repo}, callbackToken: "token",
				agentType: "claude-code", acpSessionID: "acp-1",
			}
			if container {
				input.runtime.WorkspaceDir = t.TempDir()
				input.containerTarget = &containerSnapshotTarget{workDir: repo}
			}
			if _, err := s.hibernateSessionSnapshot(context.Background(), input); err != nil {
				t.Fatal(err)
			}
			manifest := recorder.onlyCompletion(t)
			if manifest.Status != "degraded" || manifest.Degradation != "entries-skipped" {
				t.Fatalf("manifest = %s/%s, want degraded entries-skipped for a link to outside data", manifest.Status, manifest.Degradation)
			}
			if len(manifest.Skipped) != 1 || manifest.Skipped[0].Path != "~/.claude" || manifest.Skipped[0].Reason != "symbolic link to data outside the snapshot" {
				t.Fatalf("skipped = %#v, want only ~/.claude", manifest.Skipped)
			}
			omitted := map[string]string{}
			for _, entry := range manifest.Omitted {
				omitted[entry.Path] = entry.Kind
			}
			if omitted["~/latest-rollout"] != snapshotOmittedKindSymlink || omitted["~/.config/pulse/ce960fee8a1f471facc0c2387d33d865-runtime"] != snapshotOmittedKindSymlink || manifest.OmittedCount != 4 {
				t.Fatalf("omitted = %#v (count %d), want the in-HOME link, the runtime link, the FIFO and the socket", manifest.Omitted, manifest.OmittedCount)
			}
		})
	}
}

func TestNonRegularSnapshotEntryPolicy(t *testing.T) {
	for _, testCase := range []struct {
		name, kind, rel, target string
		omitted                 bool
	}{
		{"socket", snapshotOmittedKindSocket, "agent.sock", "", true},
		{"fifo", snapshotOmittedKindFIFO, "agent.fifo", "", true},
		{"device", snapshotOmittedKindDevice, "null", "", true},
		{"pulse runtime link", snapshotOmittedKindSymlink, ".config/pulse/x-runtime", "/tmp/pulse-abc", true},
		{"run link", snapshotOmittedKindSymlink, "x", "/run/user/1000/bus", true},
		{"virtualenv python", snapshotOmittedKindSymlink, "x/.venv/bin/python", "/usr/bin/python3", true},
		{"escaping tmp via ..", snapshotOmittedKindSymlink, "a", "/tmp/../persist/x", false},
		{"relative link inside home", snapshotOmittedKindSymlink, "a/b", "../c", true},
		{"absolute link inside home", snapshotOmittedKindSymlink, "a", "/home/node/.codex", true},
		{"link escaping home", snapshotOmittedKindSymlink, "a", "../../persist/data", false},
		{"link to persistent data", snapshotOmittedKindSymlink, ".claude", "/persist/claude", false},
		{"link with a tmp-like prefix", snapshotOmittedKindSymlink, "a", "/tmpdata/x", false},
		{"unreadable link", snapshotOmittedKindSymlink, "a", "", false},
	} {
		entry := nonRegularSnapshotEntry("~/"+testCase.rel, testCase.kind, "/home/node", testCase.rel, testCase.target)
		if (entry.omittedKind != "") != testCase.omitted {
			t.Fatalf("%s: omitted=%v, want %v (%#v)", testCase.name, entry.omittedKind != "", testCase.omitted, entry)
		}
	}
}

func TestApplySnapshotOmittedEntriesBoundsTheListAndKeepsTheCount(t *testing.T) {
	manifest := snapshotManifest{Skipped: []snapshotSkippedEntry{{Path: "~/big.bin", Reason: "entry exceeds size threshold", SizeBytes: 10}}}
	for index := 0; index < snapshotOmittedEntriesMax+7; index++ {
		manifest.Skipped = append(manifest.Skipped, omittedSnapshotEntry(fmt.Sprintf("~/sock-%d", index), snapshotOmittedKindSocket))
	}
	applySnapshotOmittedEntries(&manifest)
	if len(manifest.Omitted) != snapshotOmittedEntriesMax || manifest.OmittedCount != snapshotOmittedEntriesMax+7 {
		t.Fatalf("omitted %d / count %d, want %d / %d", len(manifest.Omitted), manifest.OmittedCount, snapshotOmittedEntriesMax, snapshotOmittedEntriesMax+7)
	}
	if len(manifest.Skipped) != 1 || manifest.Skipped[0].Path != "~/big.bin" {
		t.Fatalf("real data loss must stay in skipped: %#v", manifest.Skipped)
	}
}

// stop must not wait for a progress report the control plane is slow to answer.
func TestUploadHeartbeatStopsPromptlyAndReportsNothingAfterwards(t *testing.T) {
	var mu sync.Mutex
	reports := 0
	release := make(chan struct{})
	controlPlane := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		reports++
		mu.Unlock()
		select {
		case <-release:
		case <-r.Context().Done():
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	t.Cleanup(func() { close(release); controlPlane.Close() })
	s := &Server{config: &config.Config{
		ControlPlaneURL: controlPlane.URL, SessionSnapshotProgressReportInterval: 20 * time.Millisecond,
		SessionSnapshotProgressReportTimeout: 10 * time.Second,
	}}
	reporter := newSnapshotProgressReporter(s, "ws-1", "chat-1", "01GENERATION", "token")
	stop := reporter.heartbeat(context.Background(), "home-uploading")
	deadline := time.Now().Add(2 * time.Second)
	for {
		mu.Lock()
		started := reports
		mu.Unlock()
		if started > 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("heartbeat never reported")
		}
		time.Sleep(5 * time.Millisecond)
	}
	began := time.Now()
	stop()
	if waited := time.Since(began); waited > time.Second {
		t.Fatalf("stop waited %v for an in-flight report", waited)
	}
	stop() // idempotent
	mu.Lock()
	after := reports
	mu.Unlock()
	time.Sleep(100 * time.Millisecond)
	mu.Lock()
	defer mu.Unlock()
	if reports != after {
		t.Fatalf("heartbeat reported %d more times after stop", reports-after)
	}
}

func TestSanitizeSnapshotDiagnosticCatchesSignedParametersWithoutAScheme(t *testing.T) {
	for _, text := range []string{
		`<Error><Resource>/bucket/home.tar?X-Amz-Algorithm=AWS4&amp;X-Amz-Signature=` + signedQuerySecret + `</Resource></Error>`,
		`{"url":"/bucket/home.tar?a=1&X-Amz-Credential=` + signedQuerySecret + `"}`,
		`PUT /bucket/home.tar?X-Amz-Security-Token=` + signedQuerySecret,
	} {
		if got := sanitizeSnapshotDiagnostic(text); strings.Contains(got, signedQuerySecret) {
			t.Fatalf("signed parameter survived: %s", got)
		}
	}
	manifest := snapshotManifest{Omitted: []snapshotOmittedEntry{{Path: "~/link-to-https://h/x?X-Amz-Signature=" + signedQuerySecret, Kind: snapshotOmittedKindSymlink}}}
	sanitizeSnapshotManifestDiagnostics(&manifest)
	if strings.Contains(manifest.Omitted[0].Path, signedQuerySecret) {
		t.Fatalf("omitted path keeps the signed URL: %s", manifest.Omitted[0].Path)
	}
}

func TestSanitizedSnapshotErrorKeepsTheCauseButNotTheURL(t *testing.T) {
	signed := "https://acct.r2.cloudflarestorage.com/h.tar?X-Amz-Signature=" + signedQuerySecret
	err := sanitizedSnapshotError(&url.Error{Op: "Put", URL: signed, Err: context.DeadlineExceeded})
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("cause lost: %v", err)
	}
	var urlErr *url.Error
	if errors.As(err, &urlErr) {
		t.Fatalf("the chain still exposes the signed URL: %v", urlErr.URL)
	}
	if strings.Contains(err.Error(), signedQuerySecret) {
		t.Fatalf("message leaks the signed URL: %v", err)
	}
}
