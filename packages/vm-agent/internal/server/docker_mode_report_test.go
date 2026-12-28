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

type fakeDockerModeReporter struct{ mode, problem, version string }

func (f fakeDockerModeReporter) Report(context.Context) (string, string, string) {
	return f.mode, f.problem, f.version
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
		wantVersion any // nil means the dockerVersion field must be absent
		wantFields  bool
	}{
		// Deployment and standalone agents set no reporter and send no fields, as
		// agents built before this change do.
		{name: "no reporter", reporter: nil, wantFields: false},
		// Before rootless setup has run the mode is unknown and left out, which the
		// control plane reads as not reported yet.
		{name: "mode not known yet", reporter: fakeDockerModeReporter{}, wantFields: false},
		// A root node reports no version: the root path is unchanged and pins nothing.
		{name: "root daemon", reporter: fakeDockerModeReporter{mode: "root"}, wantMode: "root", wantProblem: "", wantVersion: nil, wantFields: true},
		// An empty version (daemon not yet read) is left out so it never clears a stored value.
		{name: "rootless healthy no version yet", reporter: fakeDockerModeReporter{mode: "rootless"}, wantMode: "rootless", wantProblem: "", wantVersion: nil, wantFields: true},
		{name: "rootless healthy with version", reporter: fakeDockerModeReporter{mode: "rootless", version: "29.10.2"}, wantMode: "rootless", wantProblem: "", wantVersion: "29.10.2", wantFields: true},
		{
			name:        "rootless with a problem",
			reporter:    fakeDockerModeReporter{mode: "rootless", problem: "metadata block missing", version: "29.10.2"},
			wantMode:    "rootless",
			wantProblem: "metadata block missing",
			wantVersion: "29.10.2",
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
				version, hasVersion := payload["dockerVersion"]
				if !tc.wantFields {
					if hasMode || hasProblem || hasVersion {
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
				// An empty version is left out entirely so it never overwrites a stored one.
				if tc.wantVersion == nil {
					if hasVersion {
						t.Fatalf("%s dockerVersion must be absent, got %v", callback, version)
					}
				} else if !hasVersion || version != tc.wantVersion {
					t.Fatalf("%s dockerVersion = %v (present=%v), want %v", callback, version, hasVersion, tc.wantVersion)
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
