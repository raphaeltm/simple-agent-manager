package acp

import (
	"bufio"
	_ "embed"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"os"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/workspace/vm-agent/internal/resourcehistory"
)

//go:embed network_relay.cjs
var networkRelay string

type NetworkReport = resourcehistory.NetworkReport
type networkObserver interface {
	RecordNetworkReport(NetworkReport)
}

var relayPassword = regexp.MustCompile("^[a-f0-9]{48}$")

const (
	defaultRelayStartupTimeout = 5 * time.Second
	defaultRelayHeaderTimeout  = 10 * time.Second
	defaultRelayConnectTimeout = 30 * time.Second
	defaultRelayReportInterval = 5 * time.Second
)

func relayDuration(key string, fallback time.Duration) time.Duration {
	raw := os.Getenv(key)
	if raw == "" {
		return fallback
	}
	d, err := time.ParseDuration(raw)
	if err != nil || d <= 0 {
		slog.Warn("Invalid network audit duration, using default", "key", key)
		return fallback
	}
	return d
}

func relayTimers() []string {
	// Node timers accept positive signed 32-bit millisecond delays.
	timer := func(key string, fallback time.Duration) string {
		ms := relayDuration(key, fallback).Milliseconds()
		if ms < 1 || ms > (1<<31)-1 {
			ms = fallback.Milliseconds()
		}
		return fmt.Sprintf("%s=%d", key, ms)
	}
	return []string{
		timer("NETWORK_AUDIT_HEADER_TIMEOUT", defaultRelayHeaderTimeout),
		timer("NETWORK_AUDIT_CONNECT_TIMEOUT", defaultRelayConnectTimeout),
		timer("NETWORK_AUDIT_REPORT_INTERVAL", defaultRelayReportInterval),
	}
}

func hasConfiguredProxy(env []string) bool {
	for _, entry := range env {
		key, _, _ := strings.Cut(entry, "=")
		switch strings.ToLower(key) {
		case "http_proxy", "https_proxy", "all_proxy":
			return true
		}
	}
	return false
}

func readNetworkReports(out io.Reader, sink networkObserver, ready chan<- string, lost chan<- struct{}, unavailable func()) {
	defer close(lost)
	defer close(ready)
	scanner := bufio.NewScanner(out)
	scanner.Buffer(make([]byte, 1024), 1024)
	if !scanner.Scan() {
		return
	}
	var hello struct {
		Port           int
		Password       string
		InheritedProxy bool
	}
	if json.Unmarshal(scanner.Bytes(), &hello) != nil {
		return
	}
	if hello.InheritedProxy {
		ready <- ""
		return
	}
	if hello.Port < 1 || hello.Port > 65535 || !relayPassword.MatchString(hello.Password) {
		return
	}
	ready <- fmt.Sprintf("http://sam:%s@127.0.0.1:%d", hello.Password, hello.Port)
	for scanner.Scan() {
		var r NetworkReport
		if json.Unmarshal(scanner.Bytes(), &r) == nil {
			sink.RecordNetworkReport(r)
		} else {
			unavailable()
		}
	}
	if scanner.Err() != nil {
		unavailable()
	}
}

// Claude also consults HTTPS_PROXY for plain HTTP SAM tools on loopback.
// Extend bypasses inside the workspace, where inherited settings are visible.
// Preserve a standalone wildcard and pass the command as argv, never shell text.
const localToolHosts = "127.0.0.1,localhost,::1,[::1]"
const directLocalTools = `
NO_PROXY=${NO_PROXY:-$no_proxy}
no_proxy=${no_proxy:-$NO_PROXY}
if [ "$NO_PROXY" != "*" ]; then NO_PROXY="${NO_PROXY:+$NO_PROXY,}` + localToolHosts + `"; fi
if [ "$no_proxy" != "*" ]; then no_proxy="${no_proxy:+$no_proxy,}` + localToolHosts + `"; fi
export NO_PROXY no_proxy
exec "$@"
`

// Native launches must keep resolveLocalProcessCommand's absolute PATH checks.
func withLocalToolBypass(env []string) []string {
	var upper, lower string
	for _, entry := range env {
		key, value, _ := strings.Cut(entry, "=")
		switch key {
		case "NO_PROXY":
			upper = value
		case "no_proxy":
			lower = value
		}
	}
	extend := func(value, fallback string) string {
		if value == "" {
			value = fallback
		}
		switch value {
		case "*":
			return value
		case "":
			return localToolHosts
		default:
			return value + "," + localToolHosts
		}
	}
	return mergeProcessEnv(env, []string{"NO_PROXY=" + extend(upper, lower), "no_proxy=" + extend(lower, upper)})
}

// The relay runs in the workspace, never on a Docker host. Start it without
// the adapter's credentials. A missing runtime must not block agent launch.
func attachNetworkAudit(launcher ProcessLauncher, cfg *ProcessConfig, sink networkObserver) (func(), <-chan struct{}) {
	noop := func() {
		// No attached helper to stop.
	}
	if sink == nil || hasConfiguredProxy(cfg.EnvVars) {
		return noop, nil
	}
	unavailable := sync.OnceFunc(func() {
		slog.Warn("Workspace HTTPS audit unavailable")
		sink.RecordNetworkReport(NetworkReport{Incomplete: true})
	})
	helper, err := launcher.Start(ProcessConfig{
		ContainerID: cfg.ContainerID, ContainerUser: cfg.ContainerUser, WorkDir: cfg.WorkDir,
		AcpCommand: "node", AcpArgs: []string{"-e", networkRelay}, EnvVars: relayTimers(),
	})
	if err != nil {
		unavailable()
		return noop, nil
	}
	go func() { _, _ = io.Copy(io.Discard, helper.Stderr()) }()
	ready := make(chan string, 1)
	lost := make(chan struct{})
	go readNetworkReports(helper.Stdout(), sink, ready, lost, unavailable)
	stop := sync.OnceFunc(func() {
		// EOF asks the helper for final counters. AgentProcess.Stop calls
		// cmd.Wait, which may close the stdout pipe before we read them.
		_ = helper.stdin.Close()
		select {
		case <-lost:
		case <-time.After(helper.stopGracePeriod):
			unavailable()
		}
		_ = helper.Stop()
	})
	select {
	case endpoint, ok := <-ready:
		// An explicit empty endpoint means the workspace already has a proxy.
		// A closed channel without a handshake still means startup failed.
		if ok && endpoint == "" {
			stop()
			return noop, nil
		}
		if endpoint != "" {
			if cfg.SecretEnvKeys == nil {
				cfg.SecretEnvKeys = map[string]bool{}
			}
			for _, key := range []string{"HTTPS_PROXY", "https_proxy"} {
				cfg.SecretEnvKeys[key] = true
				cfg.EnvVars = append(cfg.EnvVars, key+"="+endpoint)
			}
			cfg.auditRelay = true
			return stop, lost
		}
	case <-time.After(relayDuration("NETWORK_AUDIT_STARTUP_TIMEOUT", defaultRelayStartupTimeout)):
	}
	stop()
	unavailable()
	return noop, nil
}

type networkAuditSettings struct {
	enabled bool
	maxRows int
}

func (h *SessionHost) launchObservedProcess(launcher ProcessLauncher, audit networkAuditSettings, cfg ProcessConfig) (agentProcess, error) {
	source, ok := h.config.ToolLifecycleObserver.(interface {
		NetworkCollector() (*resourcehistory.Collector, string)
	})
	if !audit.enabled || !ok {
		return launcher.Start(cfg)
	}
	observer, chatSessionID := source.NetworkCollector()
	if observer == nil {
		return launcher.Start(cfg)
	}
	// Preview requests still count when an existing proxy rules out attaching a relay.
	observer.SetNetworkAuditMaxRows(audit.maxRows)
	relay := observer.BeginNetworkRelay(chatSessionID)
	if relay == nil {
		return launcher.Start(cfg)
	}
	stop, lost := attachNetworkAudit(launcher, &cfg, relay)
	if lost == nil {
		relay.Done()
		return launcher.Start(cfg)
	}
	p, err := launcher.Start(cfg)
	if err != nil {
		stop()
		relay.Done()
		return nil, err
	}
	// Scope both processes to this launch. Losing the proxy would otherwise
	// strand the adapter with an unusable endpoint. The host decides whether
	// it can recover safely. Never replay a prompt here.
	go func() {
		defer relay.Done()
		defer stop()
		select {
		case <-p.waitDone:
		case <-relay.Stopping():
		case <-lost:
			relay.RecordNetworkReport(NetworkReport{Incomplete: true})
			slog.Warn("Workspace HTTPS relay exited, stopping affected adapter")
			_ = p.Stop()
		}
	}()
	return p, nil
}
