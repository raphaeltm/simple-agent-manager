package acp

import (
	"bytes"
	"context"
	"encoding/pem"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

// Git lets libcurl negotiate proxy auth. A client sending Basic on its first
// CONNECT, or manually redialing after a 407, cannot exercise that retry.
func TestNetworkAuditGitHTTPS(t *testing.T) {
	prepareNetworkAudit(t)
	const ref = "0123456789abcdef0123456789abcdef01234567\trefs/heads/main\n"
	remote := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/repo/info/refs":
			io.WriteString(w, ref)
		case "/repo/HEAD":
			io.WriteString(w, "ref: refs/heads/main\n")
		default:
			http.NotFound(w, r)
		}
	}))
	defer remote.Close()
	dir := t.TempDir()
	ca := filepath.Join(dir, "remote.pem")
	cert := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: remote.Certificate().Raw})
	if err := os.WriteFile(ca, cert, 0600); err != nil {
		t.Fatal(err)
	}

	sink := auditSink{make(chan NetworkReport, 16)}
	cfg := ProcessConfig{}
	stop, _ := attachNetworkAudit(LocalLauncher{}, &cfg, sink)
	defer stop()

	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "git", "ls-remote", remote.URL+"/repo", "refs/heads/main")
	cmd.Dir = dir
	cmd.WaitDelay = time.Second
	// Isolate Git from user config, credentials and any host loopback bypass.
	cmd.Env = append([]string{
		"PATH=" + os.Getenv("PATH"), "HOME=" + dir, "GIT_CONFIG_NOSYSTEM=1",
		"GIT_TERMINAL_PROMPT=0", "GIT_SSL_CAINFO=" + ca,
	}, cfg.EnvVars...)
	out, err := cmd.Output()
	if err != nil {
		// Avoid printing arbitrary Git diagnostics containing the proxy URL.
		if exit, ok := err.(*exec.ExitError); ok && bytes.Contains(exit.Stderr, []byte("Proxy CONNECT aborted")) {
			t.Fatal("git ls-remote: Proxy CONNECT aborted")
		}
		t.Fatalf("git ls-remote: %v", err)
	}
	if string(out) != ref {
		t.Fatal("git ls-remote did not return the expected main ref")
	}
	select {
	case r := <-sink.reports:
		if r.Connections != 1 || r.Port != remote.Listener.Addr().(*net.TCPAddr).Port || r.Host != "127.0.0.1" {
			t.Fatalf("unexpected tunnel report: %+v", r)
		}
	case <-ctx.Done():
		t.Fatal("git succeeded without a reported tunnel")
	}
}
