package machine

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/config"
)

func receiveMacEvent[T any](t *testing.T, events <-chan T) T {
	t.Helper()
	select {
	case event := <-events:
		return event
	case <-time.After(2 * time.Second):
		t.Fatal("Mac observation event did not arrive")
		var zero T
		return zero
	}
}

func noMacEvent[T any](t *testing.T, events <-chan T) {
	t.Helper()
	select {
	case <-events:
		t.Fatal("Mac observation happened without an accepted registration")
	case <-time.After(20 * time.Millisecond):
	}
}

func TestMacObserverFollowsRegistrationAndSerializesRetiredGenerations(t *testing.T) {
	service, cancel := context.WithCancel(t.Context())
	defer cancel()
	started := make(chan context.Context, 4)
	stopped := make(chan struct{}, 4)
	release := make(chan struct{})
	releaseProbe := sync.OnceFunc(func() { close(release) })
	defer releaseProbe()
	var calls atomic.Int32
	observer := macToolObserver{watch: func(ctx context.Context) {
		n := calls.Add(1)
		started <- ctx
		<-ctx.Done()
		stopped <- struct{}{}
		if n == 1 {
			<-release // cancellation can precede a process finishing pipe cleanup
		}
	}}
	defer observer.stop()
	observer.renewed(service, errors.New("network unavailable"))
	noMacEvent(t, started)
	observer.renewed(service, nil)
	first := receiveMacEvent(t, started)
	observer.renewed(service, nil)
	observer.renewed(service, errors.New("temporary outage"))
	noMacEvent(t, started)
	if first.Err() != nil {
		t.Fatal("a transient outage stopped authorized discovery")
	}
	t.Log("Accepted registration starts one observer; a transient outage preserves it.")
	observer.renewed(service, fmt.Errorf("renewal refused: %w", errRemoved))
	receiveMacEvent(t, stopped)
	if !errors.Is(first.Err(), context.Canceled) {
		t.Fatal("registration revocation did not cancel its in-flight probe")
	}
	t.Log("Registration revocation canceled the active probe.")
	observer.renewed(service, nil)
	observer.renewed(service, errRemoved)
	observer.renewed(service, nil)
	noMacEvent(t, started)
	releaseProbe()
	second := receiveMacEvent(t, started)
	if second.Err() != nil || calls.Load() != 2 {
		t.Fatalf("restored registration started overlapping or duplicate observers: %d", calls.Load())
	}
	t.Log("Reacceptance waited for retired cleanup; exactly one replacement started.")
	observer.renewed(service, nil)
	noMacEvent(t, started)
	cancel()
	receiveMacEvent(t, stopped)
	receiveMacEvent(t, observer.done)
	observer.renewed(service, nil)
	noMacEvent(t, started)
	t.Log("Service cancellation stopped the replacement; no subsequent probe started.")
}

// Enter through the actual service registration path, not a manually authorized worker.
func TestMacServiceRequiresAcceptedRenewalBeforeDiscovery(t *testing.T) {
	for _, test := range []struct {
		name    string
		status  int
		removed bool
		wantRun bool
	}{
		{"accepted", 0, false, true},
		{"removed-401", http.StatusUnauthorized, false, false},
		{"removed-410", http.StatusGone, false, false},
		{"persisted-removal-outage", http.StatusBadGateway, true, false},
		{"persisted-removal-accepted", 0, true, true},
	} {
		t.Run(test.name, func(t *testing.T) {
			checkMacServiceRegistration(t, test.status, test.removed, test.wantRun)
		})
	}
}

func checkMacServiceRegistration(t *testing.T, status int, removed, wantRun bool) {
	t.Helper()
	r := newRig(t, &stubLauncher{})
	if removed {
		if err := writePrivate(r.layout.Removed(), nil); err != nil {
			t.Fatal(err)
		}
	}
	if err := r.slots.adopt(); err != nil {
		t.Fatal(err)
	}
	started := make(chan context.Context, 1)
	finished := make(chan struct{}, 1)
	checker := &macToolChecks{
		settings: config.MacToolChecks{Interval: time.Hour, Timeout: time.Hour, MaxBytes: 4096},
		client: &http.Client{Transport: macTestTransport(func(*http.Request) (*http.Response, error) {
			t.Error("an Apple request ran after service cancellation")
			return nil, context.Canceled
		})},
		run: func(ctx context.Context, _ string, _ ...string) (string, error) {
			if ctx.Err() != nil {
				return "", ctx.Err()
			}
			started <- ctx
			<-ctx.Done()
			finished <- struct{}{}
			return "", ctx.Err()
		},
	}
	r.slots.tools.host = hostTools{system: "darwin", mac: checker}
	const token = "/api/machines/NODE1/token"
	r.sam.setStatus(token, status)
	service, cancel := context.WithCancel(t.Context())
	defer cancel()
	ended := make(chan error, 1)
	go func() { ended <- stayRegistered(service, r.layout, r.slots.cp, r.slots) }()
	eventually(t, "the service renews its registration", func() bool { return len(r.sam.calls(token)) > 0 })
	if wantRun {
		probe := receiveMacEvent(t, started)
		if probe.Err() != nil {
			t.Fatal("the observer received an already-canceled registration attempt")
		}
		cancel()
		receiveMacEvent(t, finished)
	} else {
		noMacEvent(t, started)
		cancel()
	}
	if err := receiveMacEvent(t, ended); err != nil {
		t.Fatal(err)
	}
	if removed && !wantRun {
		if _, err := os.Stat(r.layout.Removed()); err != nil {
			t.Fatal("an outage lost the persisted removal state")
		}
	}
}
