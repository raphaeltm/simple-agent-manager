package acp

import (
	"bufio"
	"encoding/base64"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os/exec"
	"strings"
	"testing"
	"time"
)

type auditSink struct{ reports chan NetworkReport }

func (s auditSink) RecordNetworkReport(r NetworkReport) { s.reports <- r }

func TestNetworkAuditLocalTunnel(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("requires Node.js")
	}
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
	stop := attachNetworkAudit(LocalLauncher{}, &cfg, sink)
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
		stop := attachNetworkAudit(nil, &cfg, auditSink{})
		stop()
		if len(cfg.EnvVars) != len(env) {
			t.Fatal("unexpected proxy")
		}
	}
}
