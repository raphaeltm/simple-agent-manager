package machine

import (
	"context"
	"os"
	"testing"
)

// Run only inside a disposable Fedora fixture with older Moby and its new dependencies
// already installed. Unlike the staging proof, this checks real RPM changes without a daemon.
func TestDNFLivePackageTransaction(t *testing.T) {
	if os.Getenv("SAM_DNF_LIVE_UPGRADE") != "1" {
		t.Skip("requires disposable Fedora fixture; changes Docker RPMs")
	}
	h := newHostTools()
	engine := "moby-engine"
	if os.Getenv("SAM_DNF_LIVE_DOCKER_CE") == "1" {
		engine = "docker-ce"
	}
	before, err := h.run(t.Context(), "rpm", "-q", "--qf", "%{VERSION}", engine)
	if err != nil {
		t.Fatal(err)
	}
	// Only the daemon is stubbed; every RPM/dnf operation uses the production updater.
	h.run = func(ctx context.Context, name string, args ...string) (string, error) {
		if name == "docker" {
			return runHostTool(ctx, "rpm", "-q", "--qf", "%{VERSION}", engine)
		}
		return runHostTool(ctx, name, args...)
	}
	result := h.updateDocker(t.Context())
	want := toolUpdated
	if os.Getenv("SAM_DNF_LIVE_LOCKED") == "1" {
		want = toolFailed
		if result.Problem != problemHeld {
			t.Fatalf("locked result %+v", result)
		}
	}
	if os.Getenv("SAM_DNF_LIVE_EXCLUDED") == "1" {
		want = toolFailed
		if result.Problem != problemHeld {
			t.Fatalf("excluded result %+v", result)
		}
	}
	if os.Getenv("SAM_DNF_LIVE_OFFLINE") == "1" {
		want = toolFailed
		if result.Problem != problemSources {
			t.Fatalf("offline result %+v", result)
		}
	}
	if os.Getenv("SAM_DNF_LIVE_TEST_TRANSACTION") == "1" {
		want = toolFailed
		if result.Problem != problemPackageManager {
			t.Fatalf("test transaction result %+v", result)
		}
	}
	if result.Status != want {
		t.Fatalf("update result: %+v", result)
	}
	after, err := h.run(t.Context(), "rpm", "-q", "--qf", "%{VERSION}", engine)
	if err != nil || (after == before) != (want != toolUpdated) {
		t.Fatalf("before=%s after=%s err=%v", before, after, err)
	}
	t.Logf("Real %s RPM transaction: %s -> %s; result %s", engine, before, after, result.Status)
}
