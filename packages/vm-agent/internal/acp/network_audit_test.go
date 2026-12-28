package acp

import (
	"bufio"
	"encoding/base64"
	"fmt"
	"io"
	"net"
	"net/http"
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
}

func (o observerFixture) NetworkCollector() *resourcehistory.Collector { return o.collector }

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
		consent, measured bool
		want              string
	}{{false, true, "off"}, {true, false, "off"}, {true, true, "on"}} {
		var collector *resourcehistory.Collector
		if tc.measured {
			collector = resourcehistory.New(resourcehistory.Config{SpoolDir: t.TempDir()})
		}
		h := &SessionHost{}
		h.config.ProcessLauncher = LocalLauncher{}
		h.config.ToolLifecycleObserver = observerFixture{collector: collector}
		p, err := h.startAgentProcess(&agentStartup{networkAudit: tc.consent, envVars: []string{"SAM_NETWORK_AUDIT=1"},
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

type auditSink struct{ reports chan NetworkReport }

type relayLauncher struct {
	helpers []*AgentProcess
	missing bool
}

func (l *relayLauncher) Start(cfg ProcessConfig) (*AgentProcess, error) {
	if len(cfg.AcpArgs) != 2 || cfg.AcpArgs[1] != networkRelay {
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
		p, err := h.startAgentProcess(&agentStartup{networkAudit: true, envVars: []string{"SAM_NETWORK_AUDIT=1"},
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

func TestNetworkAuditLocalTunnel(t *testing.T) {
	prepareNetworkAudit(t)
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	go func() {
		c, e := listener.Accept()
		if e == nil {
			defer c.Close()
			io.Copy(c, c)
		}
	}()
	sink := auditSink{make(chan NetworkReport, 8)}
	cfg := ProcessConfig{EnvVars: []string{"SAM_NETWORK_AUDIT=1"}}
	stop, _ := attachNetworkAudit(LocalLauncher{}, &cfg, sink)
	defer stop()
	endpoint := strings.TrimPrefix(cfg.EnvVars[len(cfg.EnvVars)-1], "https_proxy=")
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
	const msg = "private-content"
	fmt.Fprintln(c, msg)
	if line, e := br.ReadString('\n'); e != nil || line != msg+"\n" {
		t.Fatalf("echo failed %v", e)
	}
	c.Close()
	var sent, received, connections int
	deadline := time.After(5 * time.Second)
	for sent == 0 || received == 0 {
		select {
		case r := <-sink.reports:
			if r.Host != "127.0.0.1" || r.Port != listener.Addr().(*net.TCPAddr).Port {
				t.Fatalf("unexpected report %+v", r)
			}
			sent += r.SentBytes
			received += r.ReceivedBytes
			connections += r.Connections
		case <-deadline:
			t.Fatal("no report")
		}
	}
	if sent != len(msg)+1 || received != sent || connections != 1 {
		t.Fatalf("got %d %d %d", sent, received, connections)
	}
}

func TestNetworkAuditPreservesProxy(t *testing.T) {
	for _, env := range [][]string{nil, {"SAM_NETWORK_AUDIT=0"}, {"SAM_NETWORK_AUDIT=1", "HTTPS_PROXY=http://existing"}, {"SAM_NETWORK_AUDIT=1", "all_proxy=http://existing"}} {
		cfg := ProcessConfig{EnvVars: env}
		stop, _ := attachNetworkAudit(nil, &cfg, auditSink{})
		stop()
		if len(cfg.EnvVars) != len(env) {
			t.Fatal("unexpected proxy")
		}
	}
}
