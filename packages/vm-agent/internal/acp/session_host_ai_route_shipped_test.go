package acp

import (
	"bytes"
	"context"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/samtools"
)

// recordingListener keeps the raw bytes every client sends.
type recordingListener struct {
	net.Listener
	mu  sync.Mutex
	raw bytes.Buffer
}

type recordingConn struct {
	net.Conn
	l *recordingListener
}

func (l *recordingListener) Accept() (net.Conn, error) {
	conn, err := l.Listener.Accept()
	if err != nil {
		return nil, err
	}
	return recordingConn{conn, l}, nil
}

func (c recordingConn) Read(p []byte) (int, error) {
	n, err := c.Conn.Read(p)
	c.l.mu.Lock()
	c.l.raw.Write(p[:n])
	c.l.mu.Unlock()
	return n, err
}

// The pinned CLIs, started with the environment and configuration a real chat start builds, against
// the real listener. It fails when a CLI update sends its key anywhere but in Authorization: Bearer,
// calls an AI path the listener does not forward, or is refused by one of its checks. No model is
// needed: SAM's stand-in answers with an error once the model call has arrived.
//
//	SAM_STEER_CLAUDE_CODE=$(command -v claude) SAM_STEER_CODEX=$(command -v codex) \
//	  go test ./internal/acp -run TestShippedCLIsUseTheLocalAIRoute -v
func TestShippedCLIsUseTheLocalAIRoute(t *testing.T) {
	for _, tc := range []struct {
		harness  aiHarness
		binary   string
		args     []string
		optional string // a call the CLI makes that SAM's AI proxy never served
	}{
		{aiHarnesses[0], "SAM_STEER_CLAUDE_CODE", []string{"-p", "hi"}, "HEAD /ai/anthropic/api/hello"},
		{aiHarnesses[1], "SAM_STEER_CODEX", []string{"exec", "--skip-git-repo-check", "hi"}, ""},
	} {
		t.Run(tc.harness.agentType, func(t *testing.T) {
			binary := os.Getenv(tc.binary)
			if binary == "" {
				if os.Getenv(requireRealClaudeAdapterEnv) == "1" {
					t.Fatalf("%s=1 but %s is unset", requireRealClaudeAdapterEnv, tc.binary)
				}
				t.Skipf("set %s to the pinned CLI", tc.binary)
			}
			systemPath := os.Getenv("PATH") // before the fixture puts its fake docker first
			runShippedCLI(t, tc.harness, binary, tc.args, tc.optional, systemPath)
		})
	}
}

func runShippedCLI(t *testing.T, h aiHarness, binary string, args []string, optional, systemPath string) {
	forwarded := make(chan string, 100)
	sam := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		if r.Header.Get("Authorization") != "Bearer "+fixtureCallbackToken {
			t.Errorf("%s %s reached SAM without the workspace credential", r.Method, r.URL.Path)
		}
		forwarded <- r.Method + " " + r.URL.Path
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusBadRequest)
		_, _ = io.WriteString(w, `{"type":"error","error":{"type":"invalid_request_error","message":"no model here"}}`)
	}))
	t.Cleanup(sam.Close)

	recorder := &recordingListener{}
	f := newAIRouteFixture(t, func(c *SamToolsConfig) {
		c.Proxy.Transport = sam.Client().Transport
		c.Proxy.Listen = func(string, int) (net.Listener, error) {
			l, err := net.Listen("tcp", "127.0.0.1:0")
			recorder.Listener = l
			return recorder, err
		}
	})
	f.host.config.ControlPlaneURL = sam.URL
	f.host.SetMcpServers(nil)
	cred := f.samAICredential(h)
	cred.inferenceConfig.BaseURL = sam.URL + h.basePath
	if err := f.startAgentAs(h.agentType, cred); err != nil {
		t.Fatal(err)
	}

	home := t.TempDir()
	if config, err := os.ReadFile(f.configPath); err == nil {
		if err := os.MkdirAll(filepath.Join(home, ".codex"), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(home, ".codex", "config.toml"), config, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, binary, args...)
	cmd.Dir = home
	cmd.Env = append([]string{"PATH=" + systemPath, "HOME=" + home, "TERM=dumb"}, f.lastStartup(t).envVars...)
	out, runErr := cmd.CombinedOutput()

	reached := map[string]bool{}
	for len(forwarded) > 0 {
		reached[<-forwarded] = true
	}
	if !reached["POST "+h.basePath+h.callPath] {
		t.Fatalf("the CLI's model call never reached SAM (reached: %v, exit: %v)\n%s", reached, runErr, out)
	}
	recorder.mu.Lock()
	raw := recorder.raw.String()
	recorder.mu.Unlock()
	keys := 0
	for _, line := range strings.Split(raw, "\r\n") {
		if strings.Contains(line, samtools.AIStandInKey) {
			name, value, _ := strings.Cut(line, ":")
			if !strings.EqualFold(name, "Authorization") || strings.TrimSpace(value) != "Bearer "+samtools.AIStandInKey {
				t.Errorf("the CLI sent its key outside Authorization: Bearer, in %.60q", line)
			}
			keys++
		}
		if method, rest, ok := strings.Cut(line, " "); ok && strings.HasSuffix(line, " HTTP/1.1") && strings.HasPrefix(rest, "/ai/") {
			path, _, _ := strings.Cut(strings.TrimSuffix(rest, " HTTP/1.1"), "?")
			if call := method + " " + path; !reached[call] && call != optional {
				t.Errorf("the CLI made an AI call the listener does not forward: %s", call)
			}
		}
	}
	if keys == 0 {
		t.Error("control: the CLI sent no key at all, so nothing was checked")
	}
}
