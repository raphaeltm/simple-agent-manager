package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/bootlog"
	"github.com/workspace/vm-agent/internal/bootstrap"
	"github.com/workspace/vm-agent/internal/config"
)

// Lightweight setups start a ready-made image and never build one, so they must
// neither wait for nor hold the per-node build slot. Full builds still serialize.
// Every test enters through handleCreateWorkspace, so the gate is exercised with
// the Lightweight value the real create path stores, not a hand-fed flag.

type buildSlotHarness struct {
	t        *testing.T
	s        *Server
	token    func(workspaceID string) string
	mu       sync.Mutex
	started  map[string]chan struct{}
	release  map[string]chan struct{}
	notified chan string
}

func newBuildSlotHarness(t *testing.T) *buildSlotHarness {
	t.Helper()
	h := &buildSlotHarness{
		t:        t,
		started:  map[string]chan struct{}{},
		release:  map[string]chan struct{}{},
		notified: make(chan string, 16),
	}

	originalPrepare := prepareWorkspaceForRuntime
	t.Cleanup(func() { prepareWorkspaceForRuntime = originalPrepare })
	prepareWorkspaceForRuntime = func(_ context.Context, cfg *config.Config, _ bootstrap.ProvisionState, _ *bootlog.Reporter) (bool, error) {
		started, release := h.channels(cfg.WorkspaceID)
		close(started)
		<-release
		return false, nil
	}

	controlPlane := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/build-started"):
			var body struct {
				WorkspaceID string `json:"workspaceId"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			h.notified <- body.WorkspaceID
			w.WriteHeader(http.StatusNoContent)
		case strings.HasSuffix(r.URL.Path, "/git-token"):
			_, _ = w.Write([]byte(`{"token":"git-token"}`))
		case strings.HasSuffix(r.URL.Path, "/runtime-assets"):
			_, _ = w.Write([]byte(`{"envVars":[],"files":[]}`))
		case strings.HasSuffix(r.URL.Path, "/ready"):
			w.WriteHeader(http.StatusOK)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(controlPlane.Close)

	validator, privateKey := newWorkspaceCreateJWTValidator(t, "node-1")
	h.s = newWorkspaceCreateServer(t, controlPlane.URL, validator)
	h.s.config.WorkspaceReadyCallbackTimeout = time.Second
	// The production default: one slot per node (WORKSPACE_BUILD_QUEUE_DEPTH=1).
	h.s.buildQueue = make(chan struct{}, configuredWorkspaceBuildQueueDepth(h.s.config))
	h.token = func(workspaceID string) string {
		return signWorkspaceCreateNodeToken(t, privateKey, "node-1", workspaceID)
	}
	t.Cleanup(h.releaseAll)
	return h
}

func (h *buildSlotHarness) channels(workspaceID string) (chan struct{}, chan struct{}) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.started[workspaceID] == nil {
		h.started[workspaceID] = make(chan struct{})
		h.release[workspaceID] = make(chan struct{})
	}
	return h.started[workspaceID], h.release[workspaceID]
}

func (h *buildSlotHarness) create(workspaceID string, lightweight bool) {
	h.t.Helper()
	h.channels(workspaceID)
	payload := map[string]interface{}{
		"workspaceId":   workspaceID,
		"repository":    "owner/repo",
		"branch":        "main",
		"callbackToken": "callback-token",
		"projectId":     "project-1",
		"taskId":        "task-" + workspaceID,
		"lightweight":   lightweight,
	}
	body, _ := json.Marshal(payload)
	req := httptest.NewRequest(http.MethodPost, "/workspaces", bytes.NewReader(body))
	req.Header.Set("Authorization", "Bearer "+h.token(workspaceID))
	req.Header.Set("X-SAM-Node-Id", "node-1")
	req.Header.Set("X-SAM-Workspace-Id", workspaceID)
	rec := httptest.NewRecorder()
	h.s.handleCreateWorkspace(rec, req)
	if rec.Code != http.StatusAccepted {
		h.t.Fatalf("create %s: status %d body=%s", workspaceID, rec.Code, rec.Body.String())
	}
}

func (h *buildSlotHarness) waitStarted(workspaceID string) {
	h.t.Helper()
	started, _ := h.channels(workspaceID)
	select {
	case <-started:
	case <-time.After(2 * time.Second):
		h.t.Fatalf("%s did not start provisioning", workspaceID)
	}
}

func (h *buildSlotHarness) assertNotStarted(workspaceID string) {
	h.t.Helper()
	started, _ := h.channels(workspaceID)
	select {
	case <-started:
		h.t.Fatalf("%s started provisioning while the build slot was held", workspaceID)
	case <-time.After(150 * time.Millisecond):
	}
}

func (h *buildSlotHarness) finish(workspaceID string) {
	h.t.Helper()
	_, release := h.channels(workspaceID)
	close(release)
	waitForProvisioningInactive(h.t, h.s, workspaceID)
}

// releaseAll lets every setup finish and waits for it, so no provisioning
// goroutine outlives the test. Channels stay in the maps: a setup still queued
// for the slot looks its channels up after this runs.
func (h *buildSlotHarness) releaseAll() {
	h.mu.Lock()
	ids := make([]string, 0, len(h.release))
	for id, release := range h.release {
		select {
		case <-release:
		default:
			close(release)
		}
		ids = append(ids, id)
	}
	h.mu.Unlock()
	for _, id := range ids {
		waitForProvisioningInactive(h.t, h.s, id)
	}
}

// assertNotNotified fails if workspaceID reports build-started within a short
// window. Callbacks for other workspaces are consumed and ignored.
func (h *buildSlotHarness) assertNotNotified(workspaceID string) {
	h.t.Helper()
	window := time.After(150 * time.Millisecond)
	for {
		select {
		case got := <-h.notified:
			if got == workspaceID {
				h.t.Fatalf("%s reported build-started while it was still queued for the slot", workspaceID)
			}
		case <-window:
			return
		}
	}
}

func (h *buildSlotHarness) waitNotified(workspaceID string) {
	h.t.Helper()
	deadline := time.After(2 * time.Second)
	for {
		select {
		case got := <-h.notified:
			if got == workspaceID {
				return
			}
		case <-deadline:
			h.t.Fatalf("no build-started callback for %s", workspaceID)
		}
	}
}

func TestLightweightCreateDoesNotWaitBehindAFullBuild(t *testing.T) {
	h := newBuildSlotHarness(t)

	h.create("ws-full", false)
	h.waitStarted("ws-full") // the full build now holds the only slot

	h.create("ws-light", true)
	h.waitStarted("ws-light") // starts while the full build is still running
	h.waitNotified("ws-light")

	// Liveness: the full build is still mid-provision, so the slot really was held.
	h.s.workspaceMu.RLock()
	fullActive := h.s.workspaces["ws-full"].ProvisioningActive
	h.s.workspaceMu.RUnlock()
	if !fullActive {
		t.Fatal("the full build finished early; the test did not hold the slot")
	}
}

func TestSecondFullBuildStillWaitsForTheSlot(t *testing.T) {
	h := newBuildSlotHarness(t)

	h.create("ws-full-1", false)
	h.waitStarted("ws-full-1")

	h.create("ws-full-2", false)
	h.assertNotStarted("ws-full-2")
	// While queued it must not stamp build_started_at: that would end the
	// control plane's queue-wait budget for a build that has not started.
	h.assertNotNotified("ws-full-2")

	h.finish("ws-full-1")
	h.waitStarted("ws-full-2")
	h.waitNotified("ws-full-2")
}

func TestLightweightSetupsDoNotConsumeTheSlot(t *testing.T) {
	h := newBuildSlotHarness(t)

	h.create("ws-light-1", true)
	h.create("ws-light-2", true)
	h.waitStarted("ws-light-1")
	h.waitStarted("ws-light-2") // two lightweight setups run at once on a one-slot node

	h.create("ws-full", false)
	h.waitStarted("ws-full") // and a full build still gets the slot alongside them
}

func TestLightweightSetupReportsBuildStarted(t *testing.T) {
	h := newBuildSlotHarness(t)

	// Hold the only slot first: a lightweight setup must report build-started
	// without waiting for it, not merely eventually.
	h.create("ws-full", false)
	h.waitStarted("ws-full")

	h.create("ws-light", true)
	h.waitNotified("ws-light")
	h.waitStarted("ws-light")
}

// A lightweight setup must not release a slot it never took: releaseBuildSlot
// drains whatever token is in the channel, so it would free the running full
// build's slot and let a second full build run beside it.
func TestFinishingLightweightSetupKeepsAFullBuildsSlot(t *testing.T) {
	h := newBuildSlotHarness(t)

	h.create("ws-full-1", false)
	h.waitStarted("ws-full-1")

	h.create("ws-light", true)
	h.waitStarted("ws-light")
	h.finish("ws-light")

	h.create("ws-full-2", false)
	h.assertNotStarted("ws-full-2")

	h.finish("ws-full-1")
	h.waitStarted("ws-full-2")
}

// The standalone exemption, through the restart handler: with the only slot
// held, a standalone agent's restart still finishes provisioning, while the same
// restart on a VM agent waits for the slot.
func TestRestartWaitsForTheBuildSlotOnlyWhenItCanBuild(t *testing.T) {
	for _, tc := range []struct {
		name       string
		role       string
		repo       string // "": not cloned; "no-config": clone with no devcontainer config; "config": clone with one
		wantFinish bool
	}{
		{name: "standalone", role: config.RoleStandalone, wantFinish: true},
		{name: "vm full workspace", wantFinish: false},
		// A restart or rebuild keeps the clone, and bootstrap starts the default image
		// without a build when that clone has no devcontainer config; /ready reported
		// "lightweight" for it, so the control plane does not count it as queued.
		{name: "vm full workspace, clone without a devcontainer config", repo: "no-config", wantFinish: true},
		{name: "vm full workspace, clone with a devcontainer config", repo: "config", wantFinish: false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, token, finish := newRestartGenerationTestServer(t, "stopped")
			s.config.Role = tc.role
			if tc.repo != "" {
				dir := s.workspaces["ws-restart"].WorkspaceDir
				if dir == "" {
					t.Fatal("test runtime has no WorkspaceDir")
				}
				files := map[string]string{filepath.Join(dir, ".git", "HEAD"): "ref: refs/heads/main\n"}
				if tc.repo == "config" {
					files[filepath.Join(dir, ".devcontainer", "devcontainer.json")] = "{}"
				}
				for path, body := range files {
					if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
						t.Fatal(err)
					}
					if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
						t.Fatal(err)
					}
				}
			}
			s.buildQueue = make(chan struct{}, 1)
			s.buildQueue <- struct{}{} // another build holds the only slot
			t.Cleanup(func() {
				select {
				case <-s.buildQueue:
				default:
				}
			})
			if changed, err := s.store.CompareAndSwapWorkspaceEvictionGeneration("ws-restart", "", restartTestGeneration); err != nil || !changed {
				t.Fatal(changed, err)
			}
			s.workspaces["ws-restart"].EvictionGeneration = restartTestGeneration
			body := `{"evictionGeneration":"` + restartTestNextGeneration + `","expectedEvictionGeneration":"` + restartTestGeneration + `"}`
			if rec := postWorkspaceReprovision(t, s, token, "restart", body); rec.Code != http.StatusAccepted {
				t.Fatalf("restart: %d %s", rec.Code, rec.Body)
			}
			finish(errors.New("test complete"))

			finished := false
			deadline := time.Now().Add(time.Second)
			for time.Now().Before(deadline) {
				if !s.snapshotWorkspaceRuntime(s.workspaces["ws-restart"]).ProvisioningActive {
					finished = true
					break
				}
				time.Sleep(5 * time.Millisecond)
			}
			if finished != tc.wantFinish {
				t.Fatalf("provisioning finished=%v with the slot held, want %v", finished, tc.wantFinish)
			}
			if !tc.wantFinish {
				<-s.buildQueue // free the slot so the queued restart can end
				waitForProvisioningInactive(t, s, "ws-restart")
			}
		})
	}
}

func TestProvisionBuildsDevcontainer(t *testing.T) {
	cases := []struct {
		name        string
		role        string
		lightweight bool
		want        bool
	}{
		{name: "vm full", want: true},
		{name: "vm lightweight", lightweight: true, want: false},
		// The standalone agent (Instant containers, user-owned machines) never runs a
		// devcontainer build; its restart/rebuild reprovision must not queue either.
		{name: "standalone full flag", role: config.RoleStandalone, want: false},
		{name: "standalone lightweight", role: config.RoleStandalone, lightweight: true, want: false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			s := &Server{config: &config.Config{Role: tc.role}}
			if got := s.provisionBuildsDevcontainer(WorkspaceRuntime{Lightweight: tc.lightweight}); got != tc.want {
				t.Fatalf("provisionBuildsDevcontainer = %v, want %v", got, tc.want)
			}
		})
	}
}
