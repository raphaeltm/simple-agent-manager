package machine

import (
	"context"
	"errors"
	"os"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/sysinfo"
)

// updated is a machine whose new version, the one that runs this test, has just been put in place.
func updated(t *testing.T) *rig {
	t.Helper()
	r := newRig(t, &stubLauncher{})
	next := r.layout.Binary() + ".next"
	if err := errors.Join(os.WriteFile(r.layout.Binary(), []byte("before"), 0o755), os.WriteFile(next, []byte("new"), 0o755)); err != nil {
		t.Fatal(err)
	}
	if err := r.layout.replaceBinary(next, sysinfo.Version); err != nil || r.binary() != "new" {
		t.Fatal("not updated", err)
	}
	return r
}

func (r *rig) binary() string { raw, _ := os.ReadFile(r.layout.Binary()); return string(raw) }

func TestANewVersionThatCannotReachSAMIsUndone(t *testing.T) {
	r := updated(t)
	undone := make(chan error, 1)
	if err := r.layout.beginTrial(context.Background(), 50*time.Millisecond, func(err error) { undone <- err }); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-undone:
		if !errors.Is(err, errUpdated) || r.binary() != "before" {
			t.Fatalf("%v, %q runs next", err, r.binary())
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the version before did not come back")
	}
	if !r.layout.failedLately(sysinfo.Version) || r.layout.failedLately("another") {
		t.Error("the version that failed would be installed again at once, or no other one is")
	}
	if err := writeJSONFile(r.layout.trialFile(), trial{Version: sysinfo.Version, FailedAt: time.Now().Add(-trialPause)}); err != nil || r.layout.failedLately(sysinfo.Version) {
		t.Error("it is never tried again", err)
	}
}

func TestANewVersionThatKeepsEndingIsUndone(t *testing.T) {
	r := updated(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	begin := func() error { return r.layout.beginTrial(ctx, time.Hour, func(error) {}) }
	for i := range trialStarts {
		if err := begin(); err != nil || r.binary() != "new" {
			t.Fatalf("start %d: %v", i+1, err)
		}
	}
	if err := begin(); !errors.Is(err, errUpdated) || r.binary() != "before" {
		t.Fatalf("%v, %q runs next", err, r.binary())
	}
	// With nothing to go back to it must go on, not end for ever.
	if err := writeJSONFile(r.layout.trialFile(), trial{Version: sysinfo.Version, Starts: trialStarts}); err != nil {
		t.Fatal(err)
	}
	if err := begin(); err != nil {
		t.Errorf("without an earlier version: %v", err)
	}
}

func TestANewVersionThatReachesSAMStays(t *testing.T) {
	r := updated(t)
	r.sam.answers = map[string]any{"/api/machines/NODE1/token": map[string]string{"callbackToken": "fresh", "agentRelease": sysinfo.Version}}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	undone := make(chan error, 1)
	if err := r.layout.beginTrial(ctx, time.Second, func(err error) { undone <- err }); err != nil {
		t.Fatal(err)
	}
	ended := make(chan error, 1)
	go func() { ended <- stayRegistered(ctx, r.layout, r.slots.cp, r.slots) }()
	eventually(t, "the trial ends", func() bool { return !there(r.layout.trialFile()) && !there(r.layout.previousBinary()) })
	time.Sleep(1200 * time.Millisecond)
	if len(undone) != 0 || r.binary() != "new" {
		t.Error("a version that works was undone")
	}
	cancel()
	<-ended
}
