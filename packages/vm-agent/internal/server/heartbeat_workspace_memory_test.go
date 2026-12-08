package server

import (
	"bytes"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/config"
)

// Model Docker's two-sample non-streaming latency at the actual CLI boundary.
func TestHeartbeatWorkspaceMemoryWithDockerSamplingDelay(t *testing.T) {
	for _, tc := range []struct {
		name, timeout string
		wantMemory    bool
	}{
		{"default accommodates Docker sampling", "", true},
		{"explicit short timeout remains conservative", "2s", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, payload := workspaceMemoryHeartbeatFixture(t, tc.timeout)
			var logs bytes.Buffer
			old := slog.Default()
			slog.SetDefault(slog.New(slog.NewTextHandler(&logs, nil)))
			defer slog.SetDefault(old)
			s.sendNodeHeartbeat()
			got := payload.Metrics.WorkspaceMemory
			if !tc.wantMemory {
				if len(got) != 0 {
					t.Fatalf("deadline must omit unobserved metrics: %+v", got)
				}
				if !strings.Contains(logs.String(), "level=WARN") || !strings.Contains(logs.String(), "context deadline exceeded") {
					t.Fatalf("missing production-visible reason: %s", logs.String())
				}
				return
			}
			assertWorkspaceMemorySamples(t, payload.Metrics.WorkspaceMemory)
		})
	}
}

type workspaceMemoryHeartbeatPayload struct {
	Metrics struct {
		WorkspaceMemory []workspaceMemoryMetric `json:"workspaceMemory"`
	} `json:"metrics"`
}

func workspaceMemoryHeartbeatFixture(t *testing.T, timeout string) (*Server, *workspaceMemoryHeartbeatPayload) {
	t.Helper()
	docker := filepath.Join(t.TempDir(), "docker")
	script := `#!/bin/sh
case "$1" in
 ps) printf '%s\n' '{"id":"abc123","names":"light","labelValue":"/workspace/ws-light"}' '{"id":"def456","names":"full","labelValue":"/workspace/ws-full"}' ;;
 stats) sleep 2.1; printf '%s\n' '{"ID":"abc123","Name":"light","MemUsage":"100MiB / 1GiB","MemPerc":"9.77%"}' '{"ID":"def456","Name":"full","MemUsage":"200MiB / 2GiB","MemPerc":"9.77%"}' ;;
esac
`
	if err := os.WriteFile(docker, []byte(script), 0755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("SAM_DOCKER_CLI_PATH", docker)
	t.Setenv("HEARTBEAT_DOCKER_STATS_TIMEOUT", timeout)
	t.Setenv("CONTAINER_MODE", "true")
	t.Setenv("WORKSPACE_DIR", "/workspace")
	t.Setenv("WORKSPACE_ID", "")
	t.Setenv("NODE_ID", "node-test")
	t.Setenv("CALLBACK_TOKEN_FILE", "")
	payload := new(workspaceMemoryHeartbeatPayload)

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := json.NewDecoder(r.Body).Decode(payload); err != nil {
			t.Error(err)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"status":"running"}`))
	}))

	t.Cleanup(ts.Close)
	t.Setenv("CONTROL_PLANE_URL", ts.URL)
	cfg, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	s := &Server{config: cfg, sysInfoCollector: stubCollector(1, 30, 20), done: make(chan struct{})}
	for _, light := range []bool{true, false} {
		id := "ws-full"
		if light {
			id = "ws-light"
		}
		runtime := s.upsertWorkspaceRuntime(id, "owner/repo", "main", "running", "", workspaceRuntimeOpts{Lightweight: lightweightOpt(light)})
		if runtime.Lightweight != light || runtime.ContainerLabelValue != "/workspace/"+id {
			t.Fatalf("runtime discovery: %+v", runtime)
		}
	}

	return s, payload
}

func assertWorkspaceMemorySamples(t *testing.T, got []workspaceMemoryMetric) {
	t.Helper()
	if len(got) != 2 {
		t.Fatalf("expected light and full metrics after sampling; got %+v", got)
	}
	usage := map[string]uint64{}
	for _, m := range got {
		usage[m.WorkspaceID] = m.MemoryUsageBytes
		if _, err := time.Parse(time.RFC3339Nano, m.CollectedAt); err != nil {
			t.Fatal(err)
		}
	}
	if usage["ws-light"] != 100*1024*1024 || usage["ws-full"] != 200*1024*1024 {
		t.Fatalf("wrong workspace attribution: %+v", usage)
	}
}
