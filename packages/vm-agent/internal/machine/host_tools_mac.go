package machine

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/workspace/vm-agent/internal/config"
)

// Apple's public lookup is metadata, not an installer or an account-specific offer. These fixed
// identities are a trust boundary: no URL, app ID, arguments or credentials come from SAM requests.
const xcodeLookupURL = "https://itunes.apple.com/lookup?id=497799835&country=us&entity=macSoftware"

var appleVersion = regexp.MustCompile(`^[0-9]{1,3}(?:\.[0-9]{1,3}){0,3}$`)

// macOSOffer comes from softwareupdate, not from Command Line Tools or an app-store global release.
// A nil restart flag means unknown. Sizes are Apple's download estimate, not required free space.
type macOSOffer struct {
	Version         string `json:"version"`
	RestartRequired *bool  `json:"restartRequired,omitempty"`
	SizeKB          int64  `json:"sizeKB,omitempty"`
}

type macUpdateSnapshot struct {
	SystemVersion   string
	SelectedVersion string
	Selection       string
	OSStatus        string
	Offers          *[]macOSOffer
	XcodeStatus     string
	XcodeVersion    string
	MinimumOS       string
	FileVault       string
}

type macToolChecks struct {
	mu       sync.Mutex
	last     macUpdateSnapshot
	run      func(context.Context, string, ...string) (string, error)
	client   *http.Client
	settings config.MacToolChecks
}

func newMacToolChecks() *macToolChecks {
	settings := config.LoadMacToolChecks()
	return &macToolChecks{
		settings: settings,
		run: func(ctx context.Context, name string, args ...string) (string, error) {
			return runMacProbe(ctx, settings.MaxBytes, name, args...)
		},
		client: &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }},
	}
}

// watchMacTools belongs to the machine service lifetime (run.go), never a request or renewal.
// Each attempt is bounded and independent; failure of one source must not suppress the other.
func (h hostTools) watchMacTools(ctx context.Context) {
	if h.mac == nil || ctx.Err() != nil {
		return
	}
	// Both clocks belong to the service. Slow probes never run in token renewal.
	h.mac.refreshInstalled(ctx)
	if ctx.Err() != nil {
		return
	}
	h.mac.refresh(ctx)
	local := time.NewTicker(toolReportInterval)
	defer local.Stop()
	remote := time.NewTicker(h.mac.settings.Interval)
	defer remote.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-local.C:
			h.mac.refreshInstalled(ctx)
		case <-remote.C:
			h.mac.refresh(ctx)
		}
	}
}

func (m *macToolChecks) refreshInstalled(ctx context.Context) {
	attempt, cancel := context.WithTimeout(ctx, m.settings.Timeout)
	defer cancel()
	system, xcode, selection := readMacInstalled(attempt, m.run)
	m.mu.Lock()
	m.last.SystemVersion, m.last.SelectedVersion, m.last.Selection = system, xcode, selection
	m.mu.Unlock()
}

func readMacInstalled(ctx context.Context, run func(context.Context, string, ...string) (string, error)) (system, xcode, selection string) {
	system, xcode, selection = "unknown", "unknown", "unknown"
	if version, err := run(ctx, "/usr/bin/sw_vers", "-productVersion"); err == nil && appleVersion.MatchString(version) {
		system = version
	}
	developer, err := run(ctx, "/usr/bin/xcode-select", "--print-path")
	if err != nil || !filepath.IsAbs(developer) {
		return
	}
	if filepath.Clean(developer) == "/Library/Developer/CommandLineTools" {
		selection = "command_line_tools"
		return
	}
	if filepath.Base(developer) != "Developer" {
		return
	}
	version, err := run(ctx, "/usr/bin/plutil", "-extract", "CFBundleShortVersionString", "raw", "-o", "-", filepath.Join(filepath.Dir(developer), "version.plist"))
	if err == nil && appleVersion.MatchString(version) {
		xcode, selection = version, "xcode"
	}
	return
}

func (m *macToolChecks) snapshot() macUpdateSnapshot {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.last // published slices are immutable
}

func (m *macToolChecks) refresh(ctx context.Context) {
	if ctx.Err() != nil {
		return
	}
	next := macUpdateSnapshot{OSStatus: "failed", XcodeStatus: "failed", FileVault: "unknown"}
	attempt, cancel := context.WithTimeout(ctx, m.settings.Timeout)
	vault, err := m.run(attempt, "/usr/bin/fdesetup", "status")
	cancel()
	if ctx.Err() != nil {
		return
	}
	if err == nil {
		switch strings.TrimSpace(vault) {
		case "FileVault is On.":
			next.FileVault = "on"
		case "FileVault is Off.":
			next.FileVault = "off"
		}
	}
	attempt, cancel = context.WithTimeout(ctx, m.settings.Timeout)
	listed, err := m.run(attempt, "/usr/sbin/softwareupdate", "--list")
	cancel()
	if ctx.Err() != nil {
		return
	}
	if err == nil {
		if offers, ok := readMacOSOffers(listed); ok {
			next.Offers = &offers
			next.OSStatus = "current"
			if len(offers) > 0 {
				next.OSStatus = "available"
			}
		}
	}
	attempt, cancel = context.WithTimeout(ctx, m.settings.Timeout)
	release, minimum, err := readXcodeRelease(attempt, m.client, m.settings.MaxBytes)
	cancel()
	if err == nil {
		next.XcodeStatus, next.XcodeVersion, next.MinimumOS = "known", release, minimum
	}
	m.mu.Lock()
	next.SystemVersion, next.SelectedVersion, next.Selection = m.last.SystemVersion, m.last.SelectedVersion, m.last.Selection
	m.last = next
	m.mu.Unlock()
}

// macReport never executes the owner's Xcode or asks for authentication. Slow Apple checks are
// cached by the separate observer; this path must not delay the control-plane connection.
func (h hostTools) macReport(ctx context.Context) ([]toolReport, error) {
	state := macUpdateSnapshot{OSStatus: "unknown", XcodeStatus: "unknown", FileVault: "unknown"}
	if h.mac != nil {
		state = h.mac.snapshot()
	} else {
		// Test hosts and older in-process callers can supply a local reader. Production always
		// constructs the observer in newHostTools and reads only its snapshot here.
		state.SystemVersion, state.SelectedVersion, state.Selection = readMacInstalled(ctx, h.run)
	}
	if state.OSStatus == "" {
		state.OSStatus = "unknown"
	}
	if state.XcodeStatus == "" {
		state.XcodeStatus = "unknown"
	}
	if state.FileVault == "" {
		state.FileVault = "unknown"
	}
	if state.SystemVersion == "" {
		state.SystemVersion = "unknown"
	}
	if state.SelectedVersion == "" {
		state.SelectedVersion = "unknown"
	}
	if state.Selection == "" {
		state.Selection = "unknown"
	}
	state = filterMacOffers(state)
	system := state.SystemVersion
	os := toolReport{ID: "macos", Version: system, CheckStatus: state.OSStatus, OSUpdates: state.Offers, FileVault: state.FileVault}
	xcode := toolReport{ID: "xcode", Version: state.SelectedVersion, Selection: state.Selection, CheckStatus: state.XcodeStatus}
	if state.XcodeStatus == "known" {
		xcode.CheckStatus = "current"
		if xcode.Version == "unknown" || compareAppleVersions(state.XcodeVersion, xcode.Version) > 0 {
			xcode.Latest, xcode.MinimumOS, xcode.CheckStatus = state.XcodeVersion, state.MinimumOS, "available"
		}
	}
	return []toolReport{os, xcode}, nil
}

func filterMacOffers(state macUpdateSnapshot) macUpdateSnapshot {
	// The owner may have updated since the background scan. Never suggest the cached older OS.
	if state.Offers != nil {
		offers := make([]macOSOffer, 0, len(*state.Offers))
		for _, offer := range *state.Offers {
			if state.SystemVersion == "unknown" || compareAppleVersions(offer.Version, state.SystemVersion) > 0 {
				offers = append(offers, offer)
			}
		}
		state.Offers = &offers
		if len(offers) == 0 {
			state.OSStatus = "current"
		}
	}
	return state
}

var macOfferLine = regexp.MustCompile(`^Title: macOS [^,]+, Version: ([0-9.]+), Size: ([0-9]+)Ki?B?, Recommended: (?:YES|NO)(?:, Action: ([a-z]+))?,?$`)

// A successful scan with CLT only is not an Xcode update. Unexpected macOS entries fail the scan
// rather than manufacture "current". No raw titles/labels/diagnostics leave this machine.
func readMacOSOffers(output string) ([]macOSOffer, bool) {
	offers := []macOSOffer{}
	seenResult := strings.Contains(output, "No new software available.")
	for raw := range strings.Lines(output) {
		line := strings.TrimSpace(raw)
		if strings.HasPrefix(line, "Title:") {
			seenResult = true
		}
		if !strings.HasPrefix(line, "Title: macOS ") {
			continue
		}
		match := macOfferLine.FindStringSubmatch(line)
		if match == nil || !appleVersion.MatchString(match[1]) {
			return nil, false
		}
		size, err := strconv.ParseInt(match[2], 10, 64)
		if err != nil {
			return nil, false
		}
		offer := macOSOffer{Version: match[1], SizeKB: size}
		if match[3] == "restart" {
			restart := true
			offer.RestartRequired = &restart
		}
		offers = append(offers, offer)
	}
	// Twenty is the wire contract cap, not a silently truncated selection.
	if len(offers) > 20 {
		return nil, false
	}
	slices.SortFunc(offers, func(a, b macOSOffer) int { return -compareAppleVersions(a.Version, b.Version) })
	return offers, seenResult
}

func compareAppleVersions(a, b string) int {
	left, right := strings.Split(a, "."), strings.Split(b, ".")
	for index := 0; index < max(len(left), len(right)); index++ {
		l, r := 0, 0
		if index < len(left) {
			l, _ = strconv.Atoi(left[index])
		}
		if index < len(right) {
			r, _ = strconv.Atoi(right[index])
		}
		if l != r {
			return l - r
		}
	}
	return 0
}

func readXcodeRelease(ctx context.Context, client *http.Client, maxBytes int) (string, string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, xcodeLookupURL, nil)
	if err != nil {
		return "", "", errors.New("Apple metadata request invalid")
	}
	response, err := client.Do(req)
	if err != nil {
		return "", "", errors.New("Apple metadata unavailable")
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return "", "", errors.New("Apple metadata refused")
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, int64(maxBytes)+1))
	if err != nil || len(body) > maxBytes {
		return "", "", errors.New("Apple metadata incomplete")
	}
	var catalog struct {
		ResultCount int `json:"resultCount"`
		Results     []struct {
			TrackID    int    `json:"trackId"`
			BundleID   string `json:"bundleId"`
			SellerName string `json:"sellerName"`
			Version    string `json:"version"`
			MinimumOS  string `json:"minimumOsVersion"`
		} `json:"results"`
	}
	if json.Unmarshal(body, &catalog) != nil || catalog.ResultCount != 1 || len(catalog.Results) != 1 {
		return "", "", errors.New("Apple metadata invalid")
	}
	xcode := catalog.Results[0]
	if xcode.TrackID != 497799835 || xcode.BundleID != "com.apple.dt.Xcode" || xcode.SellerName != "Apple Inc." || !appleVersion.MatchString(xcode.Version) || !appleVersion.MatchString(xcode.MinimumOS) {
		return "", "", errors.New("Apple Xcode identity or version invalid")
	}
	return xcode.Version, xcode.MinimumOS, nil
}

type macProbeBuffer struct {
	buffer    bytes.Buffer
	remaining int
}

func (b *macProbeBuffer) Write(value []byte) (int, error) {
	if len(value) > b.remaining {
		return 0, errors.New("Apple check output limit exceeded")
	}
	b.remaining -= len(value)
	return b.buffer.Write(value)
}

func runMacProbe(ctx context.Context, maxBytes int, name string, args ...string) (string, error) {
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.Env = []string{"PATH=/usr/bin:/bin:/usr/sbin:/sbin", "HOME=/var/root", "LC_ALL=C"}
	out := &macProbeBuffer{remaining: maxBytes}
	// softwareupdate writes its successful "No new software available." result to stderr.
	// Both streams share one bounded writer; only parsed metadata leaves this probe.
	cmd.Stdout, cmd.Stderr, cmd.WaitDelay = out, out, toolOutputWait
	if err := cmd.Run(); err != nil {
		return "", fmt.Errorf("Apple check failed: %w", err)
	}
	return strings.TrimSpace(out.buffer.String()), nil
}
