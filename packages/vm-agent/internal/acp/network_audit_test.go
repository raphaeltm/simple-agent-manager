package acp

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/resourcehistory"
)

type observerFixture struct {
	ToolLifecycleObserver
	collector *resourcehistory.Collector
	chatID    string
}

func (o observerFixture) NetworkCollector() (*resourcehistory.Collector, string) {
	return o.collector, o.chatID
}

func prepareNetworkAudit(t *testing.T) {
	t.Helper()
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("requires Node.js")
	}
	for _, name := range []string{"HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"} {
		t.Setenv(name, "")
		if err := os.Unsetenv(name); err != nil {
			t.Fatal(err)
		}
	}
}

func TestNetworkAuditAgentLaunch(t *testing.T) {
	prepareNetworkAudit(t)
	for _, tc := range []struct {
		supported, measured bool
		want                string
	}{{false, true, "off"}, {true, false, "off"}, {true, true, "on"}} {
		var collector *resourcehistory.Collector
		if tc.measured {
			collector = resourcehistory.New(resourcehistory.Config{SpoolDir: t.TempDir()})
		}
		h := &SessionHost{}
		h.config.ProcessLauncher = LocalLauncher{}
		h.config.ToolLifecycleObserver = observerFixture{collector: collector}
		p, err := h.startAgentProcess(&agentStartup{networkAudit: networkAuditSettings{enabled: tc.supported},
			info: agentCommandInfo{command: "node", args: []string{"-e", "process.stdout.write(process.env.HTTPS_PROXY ? 'on' : 'off')"}}})
		if err != nil {
			t.Fatal(err)
		}
		out, err := io.ReadAll(p.Stdout())
		if err != nil {
			t.Fatal(err)
		}
		if err = p.Wait(); err != nil || string(out) != tc.want {
			t.Fatalf("activation %+v output %q, err %v", tc, out, err)
		}
	}
}

func TestNetworkAuditKeepsLocalToolsDirect(t *testing.T) {
	prepareNetworkAudit(t)
	t.Setenv("NO_PROXY", "internal.example")
	t.Setenv("no_proxy", "")
	c, _ := testAuditCollector(t)
	h := &SessionHost{}
	h.config.ProcessLauncher = LocalLauncher{}
	h.config.ToolLifecycleObserver = observerFixture{collector: c}
	// Claude applies HTTPS_PROXY even to its plain HTTP SAM tools endpoint.
	// Exercise the real child environment and both spellings used by clients.
	const check = `
		for (const key of ["NO_PROXY", "no_proxy"]) {
			const skip = (process.env[key] || "").split(",");
			for (const host of ["127.0.0.1", "localhost", "::1", "internal.example"]) {
				if (!skip.includes(host)) process.exit(1);
			}
			if (skip.includes("*") || skip.includes("example.com")) process.exit(2);
		}
		if (!process.env.HTTPS_PROXY || process.argv[1] !== "test argument") process.exit(3);
	`
	p, err := h.startAgentProcess(&agentStartup{
		networkAudit: networkAuditSettings{enabled: true},
		info:         agentCommandInfo{command: "node", args: []string{"-e", check, "test argument"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := p.Wait(); err != nil {
		t.Fatalf("local tools bypass or HTTPS observation missing: %v", err)
	}
	// A shell wrapper around the native adapter would hide this launch error.
	_, err = h.startAgentProcess(&agentStartup{
		networkAudit: networkAuditSettings{enabled: true},
		info:         agentCommandInfo{command: t.TempDir() + "/absent-adapter"},
	})
	if err == nil {
		t.Fatal("expected immediate failure for a missing native adapter")
	}
}

func TestNetworkAuditContainerKeepsLocalToolsDirect(t *testing.T) {
	for _, tc := range []struct{ upper, lower, wantUpper, wantLower string }{
		{"", "", localToolHosts, localToolHosts},
		{"", "local.test", "local.test," + localToolHosts, "local.test," + localToolHosts},
		{"*", "", "*", "*"},
		{"one", "two", "one," + localToolHosts, "two," + localToolHosts},
	} {
		env := []string{"NO_PROXY=" + tc.upper, "no_proxy=" + tc.lower}
		cfg := containerLaunchConfig(ProcessConfig{auditRelay: true, AcpCommand: "sh",
			AcpArgs: []string{"-c", `printf '%s\n%s\n%s' "$NO_PROXY" "$no_proxy" "$1"`, "adapter", "a $literal arg"},
		}, containerCapabilities{})
		cmd := exec.Command(cfg.AcpCommand, cfg.AcpArgs...)
		cmd.Env = env
		got, err := cmd.Output()
		if err != nil || string(got) != tc.wantUpper+"\n"+tc.wantLower+"\na $literal arg" {
			t.Fatalf("container bypass for %v: %q, %v", env, got, err)
		}
		local := withLocalToolBypass(env)
		if strings.Join(local, "\n") != "NO_PROXY="+tc.wantUpper+"\nno_proxy="+tc.wantLower {
			t.Fatalf("native bypass for %v: %v", env, local)
		}
	}
}

type auditSink struct{ reports chan NetworkReport }

type auditUpload struct {
	NetworkAudit struct {
		Previews  []struct{ Port int }
		Truncated bool
		Rows      []struct {
			NetworkReport
			SessionID string
		}
	}
}

func testAuditCollector(t *testing.T) (*resourcehistory.Collector, <-chan auditUpload) {
	t.Helper()
	uploads := make(chan auditUpload, 1)
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/projects/project/workspace-network-audit" {
			t.Errorf("unexpected upload path: %s", r.URL.Path)
			return
		}
		var body auditUpload
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Error(err)
		}
		select {
		case uploads <- body:
		default:
			t.Error("duplicate upload")
		}
	}))
	t.Cleanup(api.Close)
	c := resourcehistory.New(resourcehistory.Config{
		ControlPlaneURL: api.URL, ProjectID: "project", WorkspaceID: "workspace",
		SpoolDir: t.TempDir(), CallbackToken: func() string { return "test" },
	})
	return c, uploads
}

func TestNetworkAuditLimitAtLaunchWithExistingProxy(t *testing.T) {
	c, uploads := testAuditCollector(t)
	c.RecordPreview("FR", 3000)
	h := NewSessionHost(SessionHostConfig{
		GatewayConfig: GatewayConfig{ContainerWorkDir: t.TempDir(), ProcessLauncher: LocalLauncher{},
			ToolLifecycleObserver: observerFixture{ToolLifecycleObserver: c, collector: c}},
		RuntimeAssetsProvider: func(context.Context) (RuntimeAssets, error) {
			return RuntimeAssets{NetworkAudit: true, NetworkAuditMaxRows: 1, EnvVars: []RuntimeEnvVar{
				{Key: "HTTPS_PROXY", Value: "http://existing"},
			}}, nil
		},
	})
	defer h.Stop()
	startup, err := h.prepareAgentStartup(t.Context(), "claude-code", &agentCredential{credential: "test", credentialKind: "api-key"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	startup.info = agentCommandInfo{command: "/bin/sh", args: []string{"-c", `test "$HTTPS_PROXY" = http://existing`}}
	p, err := h.startAgentProcess(startup)
	if err != nil {
		t.Fatal(err)
	}
	if err := p.Wait(); err != nil {
		t.Fatal(err)
	}
	c.RecordPreview("DE", 3001)
	c.Stop(t.Context())
	select {
	case chunk := <-uploads:
		audit := chunk.NetworkAudit
		if !audit.Truncated || len(audit.Previews) != 1 || audit.Previews[0].Port != 3001 {
			t.Fatalf("runtime limit not applied: %+v", audit)
		}
	default:
		t.Fatal("collector did not upload")
	}
}

type relayLauncher struct {
	helpers  []*AgentProcess
	missing  bool
	endpoint string
}

func (l *relayLauncher) Start(cfg ProcessConfig) (*AgentProcess, error) {
	if len(cfg.AcpArgs) != 2 || cfg.AcpArgs[1] != networkRelay {
		for _, env := range cfg.EnvVars {
			if endpoint, ok := strings.CutPrefix(env, "HTTPS_PROXY="); ok {
				l.endpoint = endpoint
			}
		}
		return LocalLauncher{}.Start(cfg)
	}
	if l.missing {
		return nil, exec.ErrNotFound
	}
	p, err := LocalLauncher{}.Start(cfg)
	if err == nil {
		l.helpers = append(l.helpers, p)
	}
	return p, err
}

func TestNetworkAuditRelayLifetime(t *testing.T) {
	prepareNetworkAudit(t)
	h := &SessionHost{}
	l := &relayLauncher{}
	h.config.ProcessLauncher = l
	h.config.ToolLifecycleObserver = observerFixture{collector: resourcehistory.New(resourcehistory.Config{SpoolDir: t.TempDir()})}
	start := func(want string) *AgentProcess {
		t.Helper()
		adapter := "console.log(process.env.HTTPS_PROXY ? 'on' : 'off'); process.stdin.resume()"
		p, err := h.startAgentProcess(&agentStartup{networkAudit: networkAuditSettings{enabled: true},
			info: agentCommandInfo{command: "node", args: []string{"-e", adapter}}})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = p.Stop() })
		line, err := bufio.NewReader(p.Stdout()).ReadString('\n')
		if err != nil || strings.TrimSpace(line) != want {
			t.Fatalf("proxy state %q, err %v", line, err)
		}
		return p.(*AgentProcess)
	}
	wait := func(p *AgentProcess) {
		t.Helper()
		select {
		case <-p.waitDone:
		case <-time.After(10 * time.Second):
			t.Fatal("paired process left running")
		}
	}
	first, second := start("on"), start("on")
	if len(l.helpers) != 2 {
		t.Fatal("expected independent relays")
	}
	_ = l.helpers[0].Stop()
	wait(first)
	select {
	case <-second.waitDone:
		t.Fatal("second adapter died with first relay")
	case <-l.helpers[1].waitDone:
		t.Fatal("second relay died with first relay")
	default:
	}
	_ = second.Stop()
	wait(l.helpers[1])
	l.missing = true
	start("off")
}

func (s auditSink) RecordNetworkReport(r NetworkReport) { s.reports <- r }

func TestNetworkAuditStartupDeadline(t *testing.T) {
	prepareNetworkAudit(t)
	t.Setenv("NETWORK_AUDIT_STARTUP_TIMEOUT", "1ns")
	cfg := ProcessConfig{}
	sink := auditSink{make(chan NetworkReport, 1)}
	stop, lost := attachNetworkAudit(LocalLauncher{}, &cfg, sink)
	defer stop()
	if lost != nil || len(cfg.EnvVars) != 0 {
		t.Fatal("late relay attached or left an active watchdog")
	}
	select {
	case r := <-sink.reports:
		if !r.Incomplete {
			t.Fatal("timeout not disclosed")
		}
	default:
		t.Fatal("missing timeout report")
	}
}

const auditTestMessage = "private-content"

func openAuditTunnel(t *testing.T, endpoint string) (net.Conn, int) {
	t.Helper()
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { listener.Close() })
	go func() {
		c, e := listener.Accept()
		if e == nil {
			defer c.Close()
			io.Copy(c, c)
		}
	}()
	u, err := url.Parse(endpoint)
	if err != nil || u.Host == "" || u.User == nil {
		t.Fatal("missing authenticated proxy")
	}
	dial := func(auth bool) (net.Conn, *bufio.Reader, int) {
		c, e := net.DialTimeout("tcp", u.Host, 2*time.Second)
		if e != nil {
			t.Fatal(e)
		}
		t.Cleanup(func() { c.Close() })
		c.SetDeadline(time.Now().Add(4 * time.Second))
		req := &http.Request{Method: "CONNECT", Host: listener.Addr().String(), URL: &url.URL{Opaque: listener.Addr().String()}, Header: make(http.Header)}
		if auth {
			req.Header.Set("Proxy-Authorization", "Basic "+base64.StdEncoding.EncodeToString([]byte(u.User.String())))
		}
		if e = req.Write(c); e != nil {
			t.Fatal(e)
		}
		br := bufio.NewReader(c)
		res, e := http.ReadResponse(br, req)
		if e != nil {
			t.Fatal(e)
		}
		return c, br, res.StatusCode
	}
	if _, _, code := dial(false); code != 407 {
		t.Fatalf("unauthorized %d", code)
	}
	c, br, code := dial(true)
	if code != 200 {
		t.Fatalf("CONNECT %d", code)
	}
	fmt.Fprintln(c, auditTestMessage)
	if line, e := br.ReadString('\n'); e != nil || line != auditTestMessage+"\n" {
		t.Fatalf("echo failed %v", e)
	}
	return c, listener.Addr().(*net.TCPAddr).Port
}

func TestNetworkAuditLocalTunnel(t *testing.T) {
	prepareNetworkAudit(t)
	sink := auditSink{make(chan NetworkReport, 8)}
	cfg := ProcessConfig{}
	stop, _ := attachNetworkAudit(LocalLauncher{}, &cfg, sink)
	defer stop()
	if len(cfg.EnvVars) != 2 {
		t.Fatal("default launch missing HTTPS proxy")
	}
	endpoint := strings.TrimPrefix(cfg.EnvVars[len(cfg.EnvVars)-1], "https_proxy=")
	c, port := openAuditTunnel(t, endpoint)
	c.Close()
	var sent, received, connections int
	deadline := time.After(5 * time.Second)
	for sent == 0 || received == 0 {
		select {
		case r := <-sink.reports:
			if r.Host != "127.0.0.1" || r.Port != port {
				t.Fatalf("unexpected report %+v", r)
			}
			sent += r.SentBytes
			received += r.ReceivedBytes
			connections += r.Connections
		case <-deadline:
			t.Fatal("no report")
		}
	}
	if sent != len(auditTestMessage)+1 || received != sent || connections != 1 {
		t.Fatalf("got %d %d %d", sent, received, connections)
	}
}

func TestNetworkAuditFinalFlushDrainsLiveRelay(t *testing.T) {
	prepareNetworkAudit(t)
	t.Setenv("NETWORK_AUDIT_REPORT_INTERVAL", "1h")
	c, uploads := testAuditCollector(t)
	l := &relayLauncher{}
	h := &SessionHost{}
	h.config.ProcessLauncher = l
	h.config.ToolLifecycleObserver = observerFixture{collector: c, chatID: "original"}
	p, err := h.startAgentProcess(&agentStartup{networkAudit: networkAuditSettings{enabled: true},
		info: agentCommandInfo{command: "node", args: []string{"-e", "process.stdin.resume()"}}})
	if err != nil {
		t.Fatal(err)
	}
	defer p.Stop()
	c.UpdateAttribution(resourcehistory.Attribution{SessionID: "next"})
	_, port := openAuditTunnel(t, l.endpoint)
	// Server shutdown reaches the collector with adapter and tunnel still open.
	c.Stop(t.Context())
	select {
	case upload := <-uploads:
		audit := upload.NetworkAudit
		if audit.Truncated || len(audit.Rows) != 1 {
			t.Fatalf("incomplete audit: %+v", audit)
		}
		r := audit.Rows[0]
		if r.SessionID != "original" || r.Port != port || r.Connections != 1 || r.SentBytes != len(auditTestMessage)+1 || r.ReceivedBytes != r.SentBytes {
			t.Fatalf("missing final counters or wrong chat: %+v", r)
		}
	default:
		t.Fatal("missing final audit")
	}
}

func TestNetworkAuditPreservesInheritedProxy(t *testing.T) {
	prepareNetworkAudit(t)
	t.Setenv("HTTP_PROXY", "http://existing")
	cfg := ProcessConfig{}
	sink := auditSink{make(chan NetworkReport, 1)}
	stop, lost := attachNetworkAudit(LocalLauncher{}, &cfg, sink)
	stop()
	if lost != nil || len(cfg.EnvVars) != 0 || len(sink.reports) != 0 {
		t.Fatal("inherited proxy should skip collection without reporting a failure")
	}
}

func TestNetworkAuditPreservesProxy(t *testing.T) {
	for _, env := range [][]string{{"HTTP_PROXY=http://existing"}, {"HTTPS_PROXY=http://existing"}, {"all_proxy=http://existing"}} {
		cfg := ProcessConfig{EnvVars: env}
		stop, _ := attachNetworkAudit(nil, &cfg, auditSink{})
		stop()
		if len(cfg.EnvVars) != len(env) {
			t.Fatal("unexpected proxy")
		}
	}
}
