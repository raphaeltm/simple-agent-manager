package server

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/resourcehistory"
)

// A workspace on a person's own machine cannot measure itself, and asks the machine's service.
func TestResourceHistoryOfAWorkspaceOnAnOwnMachine(t *testing.T) {
	var asked atomic.Int64
	machine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer slot-secret" || r.URL.Path != "/slots/workspace-1/usage" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		n := asked.Add(1)
		if n == 2 { // the service restarts for an update
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"error":"not measured"}`))
			return
		}
		workingSet := uint64(700)
		_ = json.NewEncoder(w).Encode(resourcehistory.Counters{CPUUsageUsec: uint64(n) * 40_000, MemoryCurrent: 1000, MemoryWorkingSet: &workingSet})
	}))
	defer machine.Close()
	uploads := make(chan []byte, 1)
	sam := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if r.Header.Get("Authorization") == "Bearer workspace-token" {
			uploads <- body
		}
	}))
	defer sam.Close()

	runtime := &WorkspaceRuntime{ID: "workspace-1", ProjectID: "project-1", Status: "running", CallbackToken: "workspace-token"}
	s := &Server{config: &config.Config{Role: config.RoleStandalone, ControlPlaneURL: sam.URL,
		ResourceUsageURL:        machine.URL + "/slots/workspace-1/usage",
		ResourceHistorySpoolDir: t.TempDir(), ResourceHistorySampleInterval: 20 * time.Millisecond,
		ResourceHistoryUploadTimeout: 5 * time.Second, HTTPCallbackTimeout: 5 * time.Second},
		callbackToken: "slot-secret", workspaces: map[string]*WorkspaceRuntime{runtime.ID: runtime}}
	s.resourceHistoryStarted.Store(true)
	s.ensureResourceHistoryForRuntime(runtime)
	for deadline := time.Now().Add(10 * time.Second); asked.Load() < 5; time.Sleep(5 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("the machine was asked %d times", asked.Load())
		}
	}
	s.stopResourceHistoryForWorkspace(runtime.ID, context.Background())

	var upload struct{ CompressedBase64 string }
	var body []byte
	select {
	case body = <-uploads:
	case <-time.After(10 * time.Second):
		t.Fatal("no history was sent")
	}
	if err := json.Unmarshal(body, &upload); err != nil {
		t.Fatal(err)
	}
	packed, _ := base64.StdEncoding.DecodeString(upload.CompressedBase64)
	reader, err := gzip.NewReader(bytes.NewReader(packed))
	if err != nil {
		t.Fatal(err)
	}
	var chunk struct{ Samples []resourcehistory.Sample }
	if err := json.NewDecoder(reader).Decode(&chunk); err != nil || len(chunk.Samples) < 4 {
		t.Fatalf("%+v %v", chunk, err)
	}
	if first := chunk.Samples[0]; first.MemoryBytes != 1000 || first.MemoryWorkingSetBytes == nil || *first.MemoryWorkingSetBytes != 700 || first.CPUMillis != 0 {
		t.Errorf("first sample: %+v", first)
	}
	if missed := chunk.Samples[1]; missed.Unsupported == "" || missed.MemoryBytes != 0 {
		t.Errorf("a sample without an answer: %+v", missed)
	}
	if next := chunk.Samples[2]; next.MemoryBytes != 1000 || next.CPUMillis != 0 || next.IntervalMillis != 0 || next.CounterReset {
		t.Errorf("the sample after it: %+v", next)
	}
	if later := chunk.Samples[3]; later.CPUMillis != 40 || later.IntervalMillis == 0 {
		t.Errorf("a later sample: %+v", later)
	}
}

// An Instant container is standalone too, but nobody there can measure it.
func TestNoResourceHistoryInAnInstantContainer(t *testing.T) {
	runtime := &WorkspaceRuntime{ID: "workspace-1", ProjectID: "project-1", Status: "running"}
	s := &Server{config: &config.Config{Role: config.RoleStandalone, ControlPlaneURL: "http://127.0.0.1:9", ResourceHistorySpoolDir: t.TempDir()},
		workspaces: map[string]*WorkspaceRuntime{runtime.ID: runtime}}
	s.ensureResourceHistoryForRuntime(runtime)
	if s.resourceHistoryCollector(runtime.ID) != nil {
		t.Error("it collects")
	}
}
