//go:build darwin

package machine

import (
	"os"
	"strings"
	"testing"
	"time"
)

func TestTheSweepThreadReadsAndWritesAtTheLowestPriority(t *testing.T) {
	got := make(chan error, 1)
	var before, after bool
	go func() {
		var err error
		if before, err = threadInBackground(); err == nil {
			if err = throttleThisThread(); err == nil {
				after, err = threadInBackground()
			}
		}
		got <- err
	}()
	if err := <-got; err != nil {
		t.Fatal(err)
	}
	if before || !after {
		t.Fatalf("in the background before: %v, after: %v; want false, then true", before, after)
	}
	if inBackground, err := threadInBackground(); err != nil || inBackground {
		t.Errorf("the test's own thread is in the background (%v, %v)", inBackground, err)
	}
}

// Measures a walk of real folders without removing anything (no users given), for the arithmetic
// of the bound: SAM_SWEEP_PROBE lists the folders, separated by colons.
func TestMeasureTheSweepOfThisMac(t *testing.T) {
	roots := os.Getenv("SAM_SWEEP_PROBE")
	if roots == "" {
		t.Skip("SAM_SWEEP_PROBE is not set")
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		if err := throttleThisThread(); err != nil {
			t.Error(err)
		}
		walk := newSweepWalk(sweepUsers{})
		start := time.Now()
		for _, root := range strings.Split(roots, ":") {
			began, entries := time.Now(), walk.entries
			if err := walk.root(t.Context(), root, nil, nil); err != nil {
				t.Error(err)
			}
			t.Logf("%s: %d entries in %s", root, walk.entries-entries, time.Since(began).Round(time.Millisecond))
		}
		elapsed := time.Since(start)
		t.Logf("walk: %d entries in %s (%.0f a second), %d folders not looked into", walk.entries, elapsed.Round(time.Millisecond), float64(walk.entries)/elapsed.Seconds(), len(walk.blind))
		for i, b := range walk.blind {
			if i == 40 {
				break
			}
			t.Logf("not looked into: %s", b)
		}
		check := newSweepWalk(sweepUsers{})
		check.verify, check.since = true, start
		began := time.Now()
		for _, root := range strings.Split(roots, ":") {
			if err := check.root(t.Context(), root, nil, nil); err != nil {
				t.Error(err)
			}
		}
		t.Logf("check: %d entries in %s, %d folders changed since the walk began", check.entries, time.Since(began).Round(time.Millisecond), check.changed)
	}()
	<-done
}
