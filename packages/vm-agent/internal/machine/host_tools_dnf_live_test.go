package machine

import (
	"context"
	"os"
	"slices"
	"testing"
)

// Run only inside a disposable Fedora fixture with older Moby and its new dependencies
// already installed. Unlike the staging proof, this checks real RPM changes without a daemon.
func TestDNFLivePackageTransaction(t *testing.T) {
	if os.Getenv("SAM_DNF_LIVE_UPGRADE") != "1" {
		t.Skip("requires disposable Fedora fixture; changes Docker RPMs")
	}
	h := newHostTools()
	before, err := h.run(t.Context(), "rpm", "-q", "--qf", "%{VERSION}", "moby-engine")
	if err != nil {
		t.Fatal(err)
	}
	_, installed := h.rpmDockerEngine(t.Context(), before)
	if len(installed) == 0 {
		t.Fatal("fixture has no matching Fedora Docker engine")
	}
	ctx, cancel := context.WithTimeout(t.Context(), preparePackagesTimeout)
	defer cancel()
	var expected []dnfChange
	check := func(text string) error {
		plan, others, err := readDNFPlan(text)
		if err != nil {
			return err
		}
		if len(others) != 0 {
			return dnfRefusal{failedUpdate(problemOtherPackages, others...)}
		}
		if expected != nil && !slices.Equal(expected, plan) {
			return dnfRefusal{failedUpdate(problemPackageManager)}
		}
		expected = plan
		return nil
	}
	if err := runConfirmedDNF(ctx, slices.Concat(dnfSafety, []string{"--downloadonly", "upgrade"}, installed), check); err != nil {
		t.Fatal(err)
	}
	if len(expected) == 0 {
		t.Fatal("fixture is already current")
	}
	if err := runConfirmedDNF(ctx, slices.Concat(dnfSafety, []string{"--cacheonly", "upgrade"}, installed), check); err != nil {
		t.Fatal(err)
	}
	after, err := h.run(t.Context(), "rpm", "-q", "--qf", "%{VERSION}", "moby-engine")
	if err != nil || after == before {
		t.Fatalf("before=%s after=%s err=%v", before, after, err)
	}
	t.Logf("Real Moby RPM upgrade: %s -> %s; download and cached install plans identical", before, after)
}
