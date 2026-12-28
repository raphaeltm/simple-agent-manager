package machine

import (
	"context"
	"errors"
	"io"
	"net/http"
	"os"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/config"
)

const appleTestXcode = `{"resultCount":1,"results":[{"trackId":497799835,"bundleId":"com.apple.dt.Xcode","sellerName":"Apple Inc.","version":"27.3","minimumOsVersion":"26.6"}]}`
const appleTestOS = `Software Update Tool
Finding available software
Software Update found the following new or updated software:
* Label: macOS New-27.3-26D1
    Title: macOS New 27.3, Version: 27.3, Size: 9000000K, Recommended: YES, Action: restart,
* Label: Command Line Tools for Xcode-27.3
    Title: Command Line Tools for Xcode, Version: 27.3, Size: 100000K, Recommended: YES,
* Label: macOS Previous-26.7.5-25K1
    Title: macOS Previous 26.7.5, Version: 26.7.5, Size: 3000000K, Recommended: YES, Action: restart,
`

type macTestTransport func(*http.Request) (*http.Response, error)

func (f macTestTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func macTestClient(t *testing.T, body string) *http.Client {
	t.Helper()
	return &http.Client{Transport: macTestTransport(func(r *http.Request) (*http.Response, error) {
		if r.URL.String() != xcodeLookupURL || r.Method != "GET" || r.Header.Get("Authorization") != "" || len(r.Cookies()) != 0 {
			t.Errorf("unexpected Apple metadata request: %s %s", r.Method, r.URL)
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body)), Header: make(http.Header)}, nil
	})}
}

func TestMacOSOffersNeverMistakeCommandLineToolsForXcode(t *testing.T) {
	offers, ok := readMacOSOffers(appleTestOS)
	if !ok || len(offers) != 2 || offers[0].Version != "27.3" || offers[1].Version != "26.7.5" || offers[0].RestartRequired == nil || !*offers[0].RestartRequired || offers[1].SizeKB != 3000000 {
		t.Fatalf("offers: %+v, %v", offers, ok)
	}
	for _, output := range []string{"No new software available.", "Title: Command Line Tools for Xcode, Version: 27.3, Size: 100K, Recommended: YES,"} {
		if offers, ok := readMacOSOffers(output); !ok || len(offers) != 0 {
			t.Fatalf("not an OS update: %v %v", offers, ok)
		}
	}
	for _, output := range []string{"Finding available software", "", "Title: macOS Future, Version: secret, Size: 100K, Recommended: YES,", strings.Repeat("Title: macOS Future, Version: 27.3, Size: 100K, Recommended: YES,\n", 21)} {
		if _, ok := readMacOSOffers(output); ok {
			t.Fatalf("invalid scan accepted: %.100s", output)
		}
	}
	noAction, ok := readMacOSOffers("Title: macOS Future, Version: 27.3, Size: 100K, Recommended: YES,")
	if !ok || noAction[0].RestartRequired != nil {
		t.Fatalf("an absent action is unknown, not no restart: %+v", noAction)
	}
}

func TestMacProbeReadsNoUpdatesFromStandardError(t *testing.T) {
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	value, err := runMacProbe(t.Context(), 128, self, "-test.run=^TestMacProbeStandardErrorHelper$", "--", "mac-probe-stderr")
	if err != nil {
		t.Fatal(err)
	}
	if offers, ok := readMacOSOffers(value); !ok || len(offers) != 0 {
		t.Fatal("successful softwareupdate result on stderr must report no offers")
	}
	if _, err := runMacProbe(t.Context(), 8, self, "-test.run=^TestMacProbeStandardErrorHelper$", "--", "mac-probe-stderr"); err == nil {
		t.Fatal("stderr must share the probe output limit")
	}
}

func TestMacProbeStandardErrorHelper(t *testing.T) {
	if os.Args[len(os.Args)-1] != "mac-probe-stderr" {
		return
	}
	_, _ = os.Stderr.WriteString("No new software available.\n")
	os.Exit(0)
}

func TestMacChecksOnlyObserveAndFailIndependently(t *testing.T) {
	for _, failing := range []string{"", "/usr/bin/fdesetup", "/usr/sbin/softwareupdate", "catalog"} {
		t.Run(failing, func(t *testing.T) {
			checker := &macToolChecks{settings: config.MacToolChecks{Timeout: time.Second, MaxBytes: 4096}, client: macTestClient(t, appleTestXcode)}
			checker.run = macFailureProbe(t, failing)
			if failing == "catalog" {
				checker.client = macTestClient(t, "invalid private output")
			}
			checker.refresh(t.Context())
			assertMacFailureSnapshot(t, failing, checker.snapshot())
		})
	}
}

func macFailureProbe(t *testing.T, failing string) func(context.Context, string, ...string) (string, error) {
	t.Helper()
	return func(ctx context.Context, name string, args ...string) (string, error) {
		if _, ok := ctx.Deadline(); !ok {
			t.Fatal("unbounded Apple check")
		}
		if name == failing {
			return "private output", errors.New("private error")
		}
		switch name + " " + strings.Join(args, " ") {
		case "/usr/bin/fdesetup status":
			return "FileVault is On.", nil
		case "/usr/sbin/softwareupdate --list":
			return appleTestOS, nil
		default:
			t.Fatalf("not a read-only fixed operation: %s %v", name, args)
			return "", nil
		}
	}
}

func assertMacFailureSnapshot(t *testing.T, failing string, state macUpdateSnapshot) {
	t.Helper()
	assertMacOSFailureSnapshot(t, failing, state)
	if failing == "catalog" {
		if state.XcodeStatus != "failed" || state.XcodeVersion != "" {
			t.Fatal(state)
		}
	} else if state.XcodeStatus != "known" || state.XcodeVersion != "27.3" || state.MinimumOS != "26.6" {
		t.Fatal(state)
	}
	if failing == "/usr/bin/fdesetup" {
		if state.FileVault != "unknown" {
			t.Fatal(state)
		}
	} else if state.FileVault != "on" {
		t.Fatal(state)
	}
}

func assertMacOSFailureSnapshot(t *testing.T, failing string, state macUpdateSnapshot) {
	t.Helper()
	if failing == "/usr/sbin/softwareupdate" {
		if state.OSStatus != "failed" || state.Offers != nil {
			t.Fatal(state)
		}
	} else if state.OSStatus != "available" || len(*state.Offers) != 2 {
		t.Fatal(state)
	}
}

func TestXcodeMetadataRequiresAppleIdentityAndBoundedValidJSON(t *testing.T) {
	for _, field := range []string{"497799835", "com.apple.dt.Xcode", "Apple Inc.", "27.3", "26.6"} {
		body := strings.Replace(appleTestXcode, field, "invalid", 1)
		if _, _, err := readXcodeRelease(t.Context(), macTestClient(t, body), 4096); err == nil {
			t.Errorf("accepted invalid %s", field)
		}
	}
	for _, body := range []string{`{"resultCount":0,"results":[]}`, appleTestXcode + "trailing", strings.Repeat(" ", 4096) + appleTestXcode} {
		if _, _, err := readXcodeRelease(t.Context(), macTestClient(t, body), 4096); err == nil {
			t.Error("accepted invalid/oversized catalog")
		}
	}
	client := newMacToolChecks().client
	if err := client.CheckRedirect(&http.Request{}, nil); !errors.Is(err, http.ErrUseLastResponse) {
		t.Fatal("metadata must not follow redirects")
	}
	client.Transport = macTestTransport(func(r *http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: 302, Header: http.Header{"Location": {"https://example.invalid/"}}, Body: io.NopCloser(strings.NewReader("")), Request: r}, nil
	})
	if _, _, err := readXcodeRelease(t.Context(), client, 4096); err == nil {
		t.Fatal("redirect accepted")
	}
}

func TestMacVersionReportNeverWaitsForAppleOrRunsXcode(t *testing.T) {
	checker := &macToolChecks{}
	checker.mu.Lock()
	checker.last = macUpdateSnapshot{SystemVersion: "26.7.5", SelectedVersion: "26.5", Selection: "xcode", OSStatus: "failed", FileVault: "on", XcodeStatus: "known", XcodeVersion: "27.3", MinimumOS: "26.6"}
	checker.mu.Unlock()
	host := hostTools{system: "darwin", mac: checker, run: func(_ context.Context, name string, args ...string) (string, error) {
		switch name + " " + strings.Join(args, " ") {
		case "/usr/bin/sw_vers -productVersion":
			return "26.7.5", nil
		case "/usr/bin/xcode-select --print-path":
			return "/Applications/Xcode.app/Contents/Developer", nil
		case "/usr/bin/plutil -extract CFBundleShortVersionString raw -o - /Applications/Xcode.app/Contents/version.plist":
			return "26.5", nil
		default:
			t.Fatalf("report ran an unexpected program: %s %v", name, args)
			return "", nil
		}
	}}
	reports, err := host.report(t.Context())
	if err != nil || len(reports) != 2 || reports[0].CheckStatus != "failed" || reports[0].FileVault != "on" || reports[1].Latest != "27.3" || reports[1].MinimumOS != "26.6" || reports[1].CanUpdate {
		t.Fatalf("%+v %v", reports, err)
	}
	checker.last.XcodeVersion = "26.5"
	reports, err = host.report(t.Context())
	if err != nil || reports[1].Latest != "" || reports[1].CheckStatus != "current" {
		t.Fatal(reports, err)
	}
	if !reflect.DeepEqual(reports, func() []toolReport { got, _ := host.report(t.Context()); return got }()) {
		t.Fatal("unchanged report is unstable")
	}
}

func TestMacObserverUsesServiceLifetimeAndStops(t *testing.T) {
	var calls atomic.Int32
	started := make(chan struct{})
	checker := &macToolChecks{settings: config.MacToolChecks{Timeout: time.Second, Interval: time.Hour, MaxBytes: 4096}, client: macTestClient(t, appleTestXcode)}
	checker.run = func(ctx context.Context, name string, args ...string) (string, error) {
		if calls.Add(1) == 1 {
			close(started)
			<-ctx.Done()
		}
		return "", ctx.Err()
	}
	host := hostTools{system: "darwin", mac: checker}
	lifetime, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() { defer close(done); host.watchMacTools(lifetime) }()
	<-started
	// Reading a snapshot cannot inherit the scan's wait, even while the scan is blocked.
	_ = checker.snapshot()
	cancel()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("observer survived service teardown")
	}
	if calls.Load() < 1 {
		t.Fatal("observer never ran")
	}
}

func TestMacObserverPublishesWhileReportsAreRead(t *testing.T) {
	var scans atomic.Int32
	checker := &macToolChecks{settings: config.MacToolChecks{Timeout: time.Second, Interval: time.Millisecond, MaxBytes: 4096}, client: macTestClient(t, appleTestXcode)}
	checker.run = func(_ context.Context, name string, _ ...string) (string, error) {
		if name == "/usr/bin/fdesetup" {
			return "FileVault is Off.", nil
		}
		if name != "/usr/sbin/softwareupdate" {
			return "", errors.New("not installed")
		}
		scans.Add(1)
		return appleTestOS, nil
	}
	lifetime, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() { defer close(done); hostTools{mac: checker}.watchMacTools(lifetime) }()
	deadline := time.After(2 * time.Second)
	for scans.Load() < 5 {
		select {
		case <-deadline:
			cancel()
			<-done
			t.Fatal("observer never published repeatedly")
		default:
		}
		state := checker.snapshot()
		if state.Offers != nil && (state.OSStatus != "available" || len(*state.Offers) != 2 || (*state.Offers)[0].Version != "27.3") {
			t.Fatal("torn snapshot", state)
		}
	}
	cancel()
	<-done
	if checker.snapshot().OSStatus != "available" {
		t.Fatal("no publication reached the report getter")
	}
}

func TestMacProbeRetainsOnlyBoundedOutputAndCancels(t *testing.T) {
	// Exercise exec's real output-copy path. Embedding bytes.Buffer here would promote ReadFrom
	// and let io.Copy bypass Write's bound. No shell is involved.
	if _, err := runMacProbe(t.Context(), 3, "/usr/bin/printf", "abcdef"); err == nil {
		t.Fatal("unbounded output accepted")
	}
	if value, err := runMacProbe(t.Context(), 6, "/usr/bin/printf", "abcdef"); err != nil || value != "abcdef" {
		t.Fatal(value, err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := runMacProbe(ctx, 32, "/usr/bin/printf", "never"); err == nil {
		t.Fatal("cancelled probe ran")
	}
}

func TestMacCachedOffersCannotRecommendDowngrades(t *testing.T) {
	offers, ok := readMacOSOffers(appleTestOS)
	if !ok {
		t.Fatal("fixture did not parse")
	}
	checker := &macToolChecks{last: macUpdateSnapshot{SystemVersion: "27.3", Offers: &offers, OSStatus: "available"}}
	host := hostTools{system: "darwin", mac: checker, run: func(_ context.Context, name string, _ ...string) (string, error) {
		if name == "/usr/bin/sw_vers" {
			return "27.3", nil
		}
		return "", errors.New("not selected")
	}}
	report, err := host.report(t.Context())
	if err != nil || report[0].OSUpdates == nil || len(*report[0].OSUpdates) != 0 || report[0].CheckStatus != "current" {
		t.Fatal(report, err)
	}
	if len(*checker.snapshot().Offers) != 2 {
		t.Fatal("report mutated the cached snapshot")
	}
}

func TestMacVersionObservationUsesOnlyMetadataAndRejectsBadPaths(t *testing.T) {
	for _, selected := range []string{"relative/Developer", "/tmp/Xcode.app", "/tmp/Fake.app/Contents/Developer", "/Library/Developer/CommandLineTools"} {
		checker := &macToolChecks{settings: config.MacToolChecks{Timeout: time.Second}}
		checker.run = func(ctx context.Context, name string, args ...string) (string, error) {
			if _, ok := ctx.Deadline(); !ok {
				t.Fatal("unbounded local observation")
			}
			switch name {
			case "/usr/bin/sw_vers":
				return "26.7.5", nil
			case "/usr/bin/xcode-select":
				return selected, nil
			case "/usr/bin/plutil":
				return "not-a-version-or-any-secret", nil
			default:
				t.Fatalf("owner executable ran: %s %v", name, args)
				return "", nil
			}
		}
		checker.refreshInstalled(t.Context())
		reports, err := (hostTools{system: "darwin", mac: checker, run: func(context.Context, string, ...string) (string, error) {
			t.Fatal("renewal must not execute a local probe")
			return "", nil
		}}).report(t.Context())
		if err != nil || reports[0].Version != "26.7.5" || reports[1].Version != "unknown" {
			t.Fatal(reports, err)
		}
		if selected == "/Library/Developer/CommandLineTools" && reports[1].Selection != "command_line_tools" {
			t.Fatal(reports)
		}
	}
}
