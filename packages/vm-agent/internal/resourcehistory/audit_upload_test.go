package resourcehistory

import (
	"bytes"
	"compress/gzip"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestNetworkAuditUploadIsolation(t *testing.T) {
	for _, status := range []int{404, 410, 408, 429, 503} {
		t.Run(http.StatusText(status), func(t *testing.T) {
			testAuditUploadStatus(t, status)
		})
	}
}

func testAuditUploadStatus(t *testing.T, status int) {
	var mu sync.Mutex
	var resources, audits []int64
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		if r.Method != "POST" || r.Header.Get("Authorization") != "Bearer callback" {
			t.Error("missing callback authentication or incorrect method")
		}
		data, err := io.ReadAll(r.Body)
		var body struct {
			uploadBody
			NetworkAudit *auditBatch `json:"networkAudit"`
		}
		if err != nil || json.Unmarshal(data, &body) != nil || body.WorkspaceID != "ws" || body.NodeID != "node" || body.StartedAt == 0 || body.EndedAt < body.StartedAt {
			t.Errorf("bad upload: %s", data)
			return
		}
		switch r.URL.Path {
		case "/api/projects/project/workspace-resource-history":
			resources = append(resources, body.ChunkSequence)
			compressed, err := base64.StdEncoding.DecodeString(body.CompressedBase64)
			if err != nil {
				t.Error(err)
				return
			}
			reader, err := gzip.NewReader(bytes.NewReader(compressed))
			if err != nil {
				t.Error(err)
				return
			}
			defer reader.Close()
			payload, err := io.ReadAll(reader)
			if err != nil || body.SampleCount != 1 || body.NetworkAudit != nil || bytes.Contains(payload, []byte("networkAudit")) || bytes.Contains(payload, []byte("private.example")) {
				t.Errorf("resource payload includes audit or invalid: %s", payload)
			}
		case "/api/projects/project/workspace-network-audit":
			audits = append(audits, body.ChunkSequence)
			if body.CompressedBase64 != "" || body.SessionID != "" || body.NetworkAudit == nil || len(body.NetworkAudit.Rows) != 1 || body.NetworkAudit.Rows[0].Host != "private.example" {
				t.Errorf("bad audit: %s", data)
			}
			if len(audits) <= 2 {
				w.WriteHeader(status)
			}
		default:
			t.Errorf("unexpected path %s", r.URL.Path)
		}
	}))
	defer server.Close()
	cfg := Config{ControlPlaneURL: server.URL, ProjectID: "project", WorkspaceID: "ws", NodeID: "node", SessionID: "other", SpoolDir: t.TempDir(), CallbackToken: func() string { return "callback" }}
	c := New(cfg)
	c.RecordNetworkReport(NetworkReport{Host: "private.example", Port: 443, Connections: 1})
	for i := range 2 {
		c.samples = []Sample{{T: int64(i)}}
		c.flush(t.Context(), false)
	}
	successor := New(cfg)
	successor.retrySpool(t.Context())
	successor.retrySpool(t.Context())
	mu.Lock()
	defer mu.Unlock()
	if len(resources) != 2 || resources[1] <= resources[0] {
		t.Fatalf("ordinary resources stalled or retried: %v", resources)
	}
	want := []int64{resources[0]}
	if status == 408 || status == 429 || status == 503 {
		want = append(want, resources[0], resources[0])
	}
	if !slices.Equal(audits, want) {
		t.Fatalf("audit delivery: got %v, want %v", audits, want)
	}
}

func TestNetworkAuditSharesSpoolBudgetWithoutEvictingResources(t *testing.T) {
	dir := t.TempDir()
	c := New(Config{SpoolDir: dir, SpoolMaxBytes: 32})
	resource := filepath.Join(dir, "00000000000000000001.json")
	audit := filepath.Join(dir, "00000000000000000002.audit")
	for _, path := range []string{resource, audit} {
		if err := os.WriteFile(path, make([]byte, 32), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := c.enforceSpoolBudget(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(resource); err != nil {
		t.Fatalf("resource evicted: %v", err)
	}
	if _, err := os.Stat(audit); !os.IsNotExist(err) {
		t.Fatal("audit exceeded spool budget")
	}
}

func TestNetworkAuditUnauthorizedPausesOnlyRejectedEndpoint(t *testing.T) {
	var mu sync.Mutex
	var paths []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		path := filepath.Base(r.URL.Path)
		paths = append(paths, path)
		if path == "workspace-network-audit" && r.Header.Get("Authorization") == "Bearer expired" {
			w.WriteHeader(http.StatusUnauthorized)
		}
	}))
	defer server.Close()
	token := "expired"
	c := New(Config{SpoolDir: t.TempDir(), ControlPlaneURL: server.URL, WorkspaceID: "ws", ProjectID: "project", CallbackToken: func() string { return token }})
	c.RecordPreview("FR", 3000)
	c.flush(t.Context(), false)
	c.samples = []Sample{{T: 1}}
	c.flush(t.Context(), false)
	c.retrySpool(t.Context())
	token = "replacement"
	c.retrySpool(t.Context())
	c.retrySpool(t.Context())
	mu.Lock()
	defer mu.Unlock()
	want := []string{"workspace-network-audit", "workspace-resource-history", "workspace-network-audit"}
	if !slices.Equal(paths, want) {
		t.Fatalf("unexpected callback attempts: got %v, want %v", paths, want)
	}
}

func TestNetworkAuditCollectorHandoffDoesNotOverwritePendingBatch(t *testing.T) {
	cfg := Config{SpoolDir: t.TempDir(), Now: func() time.Time { return time.Unix(100, 0) }}
	first := New(cfg)
	successor := New(cfg)
	// A successor can publish while the retiring collector drains its final reports.
	for i, collector := range []*Collector{first, successor, first} {
		collector.RecordPreview("FR", 3000+i)
		collector.flush(t.Context(), false)
	}
	files, err := filepath.Glob(filepath.Join(cfg.SpoolDir, "*.audit"))
	if err != nil || len(files) != 3 {
		t.Fatalf("audit sequence reused across collectors: %v, %v", files, err)
	}
}

func TestNetworkAuditReplayDiscardsExpiredBatches(t *testing.T) {
	now := time.Unix(100, 0)
	cfg := Config{SpoolDir: t.TempDir(), Now: func() time.Time { return now }}
	c := New(cfg)
	c.RecordPreview("FR", 3000)
	c.flush(t.Context(), false)
	now = now.Add(7 * 24 * time.Hour)
	c.RecordPreview("DE", 3001)
	c.flush(t.Context(), false)
	var received atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		received.Add(1)
		var body struct {
			EndedAt int64 `json:"endedAt"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil || body.EndedAt != now.UnixMilli() {
			t.Errorf("expired audit replayed: %d", body.EndedAt)
		}
	}))
	defer server.Close()
	cfg.ControlPlaneURL = server.URL
	cfg.ProjectID = "project"
	cfg.CallbackToken = func() string { return "callback" }
	New(cfg).retrySpool(t.Context())
	if received.Load() != 1 {
		t.Fatal("expected only the current audit to upload")
	}
	files, err := filepath.Glob(filepath.Join(cfg.SpoolDir, "*.audit"))
	if err != nil || len(files) != 0 {
		t.Fatalf("audit backlog failed to drain: %v, %v", files, err)
	}
}
