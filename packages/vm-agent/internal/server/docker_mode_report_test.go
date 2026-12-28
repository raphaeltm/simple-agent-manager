package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/config"
)

type fakeDockerModeReporter struct{ mode, problem string }

func (f fakeDockerModeReporter) Report(context.Context) (string, string) {
	return f.mode, f.problem
}

// dockerModeCallbackPayloads drives the real ready and heartbeat senders against a fake
// control plane and returns the payload each one posted.
func dockerModeCallbackPayloads(t *testing.T, reporter DockerModeReporter) map[string]map[string]any {
	t.Helper()
	var mu sync.Mutex
	seen := map[string]map[string]any{}
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer r.Body.Close()
		var payload map[string]any
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			t.Errorf("decode %s payload: %v", r.URL.Path, err)
		}
		mu.Lock()
		seen[r.URL.Path] = payload
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(heartbeatResponse{
			Status:          "running",
			LastHeartbeatAt: time.Now().UTC().Format(time.RFC3339),
			HealthStatus:    "healthy",
		})
	}))
	t.Cleanup(ts.Close)

	cfg := &config.Config{
		ControlPlaneURL:   ts.URL,
		NodeID:            "node-docker-mode",
		CallbackToken:     "callback-token",
		HeartbeatInterval: time.Minute,
	}
	s := &Server{
		config:        cfg,
		callbackToken: cfg.CallbackToken,
		errorReporter: newTestErrorReporter(),
		done:          make(chan struct{}),
	}
	if reporter != nil {
		s.SetDockerModeReporter(reporter)
	}
	s.sendNodeReady()
	s.sendNodeHeartbeat()

	ready := seen["/api/nodes/node-docker-mode/ready"]
	heartbeat := seen["/api/nodes/node-docker-mode/heartbeat"]
	// Liveness: both callbacks were really sent, so an absent field below means the
	// field was left out, not that nothing was posted.
	if ready == nil || heartbeat == nil {
		t.Fatalf("expected ready and heartbeat callbacks, got %v", seen)
	}
	return map[string]map[string]any{"ready": ready, "heartbeat": heartbeat}
}

func TestDockerModeReachesReadyAndHeartbeat(t *testing.T) {
	cases := []struct {
		name        string
		reporter    DockerModeReporter
		wantMode    any
		wantProblem any
		wantFields  bool
	}{
		// Deployment and standalone agents set no reporter and send no fields, as
		// agents built before this change do.
		{name: "no reporter", reporter: nil, wantFields: false},
		// Before rootless setup has run the mode is unknown and left out, which the
		// control plane reads as not reported yet.
		{name: "mode not known yet", reporter: fakeDockerModeReporter{}, wantFields: false},
		{name: "root daemon", reporter: fakeDockerModeReporter{mode: "root"}, wantMode: "root", wantProblem: "", wantFields: true},
		{name: "rootless healthy", reporter: fakeDockerModeReporter{mode: "rootless"}, wantMode: "rootless", wantProblem: "", wantFields: true},
		{
			name:        "rootless with a problem",
			reporter:    fakeDockerModeReporter{mode: "rootless", problem: "metadata block missing"},
			wantMode:    "rootless",
			wantProblem: "metadata block missing",
			wantFields:  true,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			payloads := dockerModeCallbackPayloads(t, tc.reporter)
			for callback, payload := range payloads {
				if _, ok := payload["agentVersion"]; !ok {
					t.Fatalf("%s payload lost agentVersion: %v", callback, payload)
				}
				mode, hasMode := payload["dockerMode"]
				problem, hasProblem := payload["dockerModeProblem"]
				if !tc.wantFields {
					if hasMode || hasProblem {
						t.Fatalf("%s payload must leave docker mode out, got %v", callback, payload)
					}
					continue
				}
				if !hasMode || mode != tc.wantMode {
					t.Fatalf("%s dockerMode = %v, want %v", callback, mode, tc.wantMode)
				}
				// A cleared problem is sent as "" so the control plane clears its record.
				if !hasProblem || problem != tc.wantProblem {
					t.Fatalf("%s dockerModeProblem = %v (present=%v), want %q", callback, problem, hasProblem, tc.wantProblem)
				}
			}
		})
	}
}

// The reporter is set from main while heartbeats may already be running.
func TestDockerModeReporterSetConcurrentlyWithReads(t *testing.T) {
	s := &Server{}
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		for i := 0; i < 200; i++ {
			s.SetDockerModeReporter(fakeDockerModeReporter{mode: "rootless"})
		}
	}()
	reads := 0
	go func() {
		defer wg.Done()
		for i := 0; i < 200; i++ {
			payload := map[string]interface{}{}
			s.addDockerMode(context.Background(), payload)
			reads++
		}
	}()
	wg.Wait()
	payload := map[string]interface{}{}
	s.addDockerMode(context.Background(), payload)
	if payload["dockerMode"] != "rootless" || reads != 200 {
		t.Fatalf("payload = %v after %d reads", payload, reads)
	}
}
