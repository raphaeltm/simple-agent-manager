//go:build integration && darwin

package machine

import (
	"context"
	"encoding/json"
	"os"
	"testing"
	"time"
)

// Run only on an explicitly approved test Mac. This test observes Apple metadata; it never installs,
// downloads an installer, changes FileVault, asks for credentials or executes Xcode.
func TestReadOnlyAppleChecksOnARealMac(t *testing.T) {
	if os.Getenv("SAM_TEST_MAC_TOOL_CHECKS") != "1" {
		t.Skip("requires an approved test Mac and Apple network access")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 11*time.Minute)
	defer cancel()
	host := newHostTools()
	host.mac.refreshInstalled(ctx)
	host.mac.refresh(ctx)
	reports, err := host.report(ctx)
	if err != nil || len(reports) != 2 {
		t.Fatalf("machine report unavailable: %v", err)
	}
	if reports[0].ID != "macos" || !appleVersion.MatchString(reports[0].Version) || reports[0].OSUpdates == nil || reports[0].CheckStatus == "failed" {
		t.Fatal("Apple macOS check did not produce a complete result")
	}
	if reports[1].ID != "xcode" || reports[1].CheckStatus == "failed" || reports[1].CheckStatus == "unknown" {
		t.Fatal("Apple public Xcode release could not be checked")
	}
	if reports[0].FileVault != "on" && reports[0].FileVault != "off" {
		t.Fatal("FileVault state unavailable under this test identity")
	}
	for _, report := range reports {
		if report.CanUpdate || toolUpdaters["darwin"][report.ID] != nil {
			t.Fatal("Apple reports must never enable an updater")
		}
	}
	// Only sanitized, bounded report fields: no hostname, account name, selected path or raw logs.
	encoded, err := json.Marshal(reports)
	if err != nil {
		t.Fatal(err)
	}
	t.Log(string(encoded))
}
