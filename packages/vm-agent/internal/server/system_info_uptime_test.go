package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/sysinfo"
)

func TestSystemInfoHostUptimeBypassesFullMetricsCache(t *testing.T) {
	fx := newDiagnosticAuthFixture(t)
	defer fx.stop()
	t.Setenv("PATH", t.TempDir())
	uptime := "120.00 0.00"
	uptimeReads := 0
	collector := sysinfo.NewCollector(sysinfo.CollectorConfig{
		NoDocker: true,
		CacheTTL: time.Hour,
		ReadFileFunc: func(path string) (string, error) {
			if path == "/proc/uptime" {
				uptimeReads++
				return uptime, nil
			}
			content, err := os.ReadFile(path)
			return string(content), err
		},
	})
	fx.server.sysInfoCollector = collector
	read := func(token string) (int, float64, string) {
		t.Helper()
		req := httptest.NewRequest(http.MethodGet, "/system-info", nil)
		req.Header.Set("Authorization", "Bearer "+token)
		rec := httptest.NewRecorder()
		fx.server.handleSystemInfo(rec, req)
		if rec.Code != http.StatusOK {
			return rec.Code, 0, ""
		}
		var body struct {
			Uptime           sysinfo.UptimeInfo `json:"uptime"`
			HostUptimeSource string             `json:"hostUptimeSource"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		if rec.Header().Get("Cache-Control") != "no-store" {
			t.Fatal("host evidence is cacheable")
		}
		return rec.Code, body.Uptime.Seconds, body.HostUptimeSource
	}
	for _, token := range []string{"", fx.workspaceMgmtA} {
		status, _, _ := read(token)
		if status == http.StatusOK || uptimeReads != 0 {
			t.Fatal("host uptime was read without node authorization")
		}
	}
	status, before, _ := read(fx.nodeToken)
	if status != http.StatusOK || before != 120 {
		t.Fatalf("initial sample: status%d uptime%v", status, before)
	}
	uptime = "170.00 0.00"
	status, after, source := read(fx.nodeToken)
	if status != http.StatusOK || after != 170 || source != "proc-uptime-live-v1" {
		t.Fatalf("stale host sample: status%d uptime%v source%q", status, after, source)
	}
	// This must exercise the cache, rather than pass because no cached sample exists.
	cached, err := collector.Collect()
	if err != nil || cached.Uptime.Seconds != 120 {
		t.Fatalf("full-metrics cache was not held: %+v %v", cached, err)
	}
}
