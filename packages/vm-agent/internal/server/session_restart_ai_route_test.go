package server

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/acp"
	"github.com/workspace/vm-agent/internal/samtools"
)

// A chat in SAM AI proxy mode on a rented VM reaches the AI proxy through a local listener in its
// devcontainer (acp.SessionHost.prepareAIRoute). When the VM agent restarts, the chat comes back
// through ResumeRememberedSessions; these tests check that it comes back with a live route of its
// own, and that a chat that never had one does not get one.

// aiRouteVM is a rentedVM whose control plane is reached over TLS, as the route requires, and whose
// coding agents run in a devcontainer.
type aiRouteVM struct {
	*rentedVM
	cp       *httptest.Server
	samProxy bool // the agent-key callback answers in SAM AI proxy mode

	mu       sync.Mutex
	starts   [][]string // the environment of every coding agent process started
	upstream []string   // the credential each AI call reached the proxy with
}

func newAIRouteVM(t *testing.T, samProxy bool) *aiRouteVM {
	t.Helper()
	installRouteFakeDocker(t)
	vm := &aiRouteVM{rentedVM: newRentedVM(t), samProxy: samProxy}
	inner := vm.control.Config.Handler
	vm.cp = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/agent-key") && vm.samProxy:
			_ = json.NewEncoder(w).Encode(map[string]any{
				"apiKey": "__platform_proxy__", "credentialKind": "api-key", "credentialSource": "platform",
				"credentialProvider": "anthropic", "credentialReference": "platform_proxy:anthropic", "providerMode": "sam-proxy",
				"inferenceConfig": map[string]any{"provider": "anthropic-proxy", "baseURL": vm.cp.URL + "/ai/anthropic",
					"model": "fixture-model", "apiKeySource": "callback-token"}})
		case strings.HasPrefix(r.URL.Path, "/ai/"):
			credential := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
			if credential == "" {
				credential = r.Header.Get("X-Api-Key")
			}
			vm.mu.Lock()
			vm.upstream = append(vm.upstream, credential)
			vm.mu.Unlock()
			if credential != "token" { // the workspace credential upsertWorkspaceRuntime records
				http.Error(w, "Invalid or expired token", http.StatusUnauthorized)
				return
			}
			_, _ = io.WriteString(w, "model reply")
		default:
			inner.ServeHTTP(w, r)
		}
	}))
	t.Cleanup(vm.cp.Close)
	return vm
}

// startAgent is a new VM agent process configured as server_constructor.go configures it on a
// rented VM with the local routes on. The devcontainer is this test process: its inspector reports
// this PID and the listener opens on loopback, because entering a network namespace needs root
// (internal/samtools covers the namespace listener itself).
func (vm *aiRouteVM) startAgent(agent string) *Server {
	s := vm.rentedVM.startAgent(agent)
	s.acpConfig.ControlPlaneURL = vm.cp.URL
	s.acpConfig.HTTPClient = vm.cp.Client()
	// The restart reports to SAM go through the server's shared client, which is used as is when the
	// caller's timeout matches its own.
	s.acpConfig.ActivityReportTimeout = 10 * time.Second
	s.httpClient = &http.Client{Timeout: s.acpConfig.ActivityReportTimeout, Transport: vm.cp.Client().Transport}
	s.acpConfig.ContainerResolver = func() (string, error) { return "container-1", nil }
	s.acpConfig.ProcessLauncher = recordingLauncher{inner: s.acpConfig.ProcessLauncher, vm: vm}
	s.acpConfig.SamTools = acp.SamToolsConfig{
		Enabled: true,
		AIRoute: true,
		Proxy: samtools.Config{
			Transport: vm.cp.Client().Transport,
			Listen:    func(string, int) (net.Listener, error) { return net.Listen("tcp", "127.0.0.1:0") },
		},
		Inspector:       func(context.Context, string) (int, error) { return os.Getpid(), nil },
		InspectTimeout:  5 * time.Second,
		HostNamespaceID: "fixture-host-namespace",
	}
	return s
}

type recordingLauncher struct {
	inner acp.ProcessLauncher
	vm    *aiRouteVM
}

func (l recordingLauncher) Start(cfg acp.ProcessConfig) (*acp.AgentProcess, error) {
	l.vm.mu.Lock()
	l.vm.starts = append(l.vm.starts, append([]string(nil), cfg.EnvVars...))
	l.vm.mu.Unlock()
	return l.inner.Start(cfg)
}

func (vm *aiRouteVM) startCount() int {
	vm.mu.Lock()
	defer vm.mu.Unlock()
	return len(vm.starts)
}

// lastAgentEnv returns the environment of the newest coding agent process.
func (vm *aiRouteVM) lastAgentEnv(t *testing.T) map[string]string {
	t.Helper()
	vm.mu.Lock()
	defer vm.mu.Unlock()
	if len(vm.starts) == 0 {
		t.Fatal("no coding agent was started")
	}
	env := map[string]string{}
	for _, kv := range vm.starts[len(vm.starts)-1] {
		name, value, _ := strings.Cut(kv, "=")
		env[name] = value
	}
	return env
}

// callAI makes an AI call as the coding agent would, with the key it was given.
func callAI(base, key string) (int, error) {
	req, _ := http.NewRequest(http.MethodPost, base+"/v1/messages", strings.NewReader("{}"))
	req.Header.Set("Authorization", "Bearer "+key)
	res, err := (&http.Client{Timeout: 5 * time.Second}).Do(req)
	if err != nil {
		return 0, err
	}
	defer res.Body.Close()
	body, _ := io.ReadAll(res.Body)
	if res.StatusCode == http.StatusOK && string(body) != "model reply" {
		return 0, nil // answered, but not by the AI proxy
	}
	return res.StatusCode, nil
}

// assertRouted: the newest coding agent holds only the stand-in, its address is a loopback listener,
// and an AI call through it reaches the proxy with the workspace credential.
func (vm *aiRouteVM) assertRouted(t *testing.T) string {
	t.Helper()
	env := vm.lastAgentEnv(t)
	base, key := env["ANTHROPIC_BASE_URL"], env["ANTHROPIC_AUTH_TOKEN"]
	if key != samtools.AIStandInKey {
		t.Fatalf("the coding agent's key is not the stand-in (len %d)", len(key))
	}
	if !strings.HasPrefix(base, "http://127.0.0.1:") || !strings.HasSuffix(base, "/ai/anthropic") {
		t.Fatalf("the coding agent's AI address is %q, want the local route", base)
	}
	if status, err := callAI(base, key); err != nil || status != http.StatusOK {
		t.Fatalf("AI call through the local route: %d %v", status, err)
	}
	return base
}

func installRouteFakeDocker(t *testing.T) {
	t.Helper()
	dir := t.TempDir()
	script := `#!/bin/sh
case " $* " in
  *" printenv CODEX_HOME "*) exit 1 ;;
  *" id -un "*) exit 1 ;;
  *" printenv HOME "*) printf '/home/testuser\n'; exit 0 ;;
  *) exit 0 ;;
esac
`
	if err := os.WriteFile(filepath.Join(dir, "docker"), []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
}

// A chat that had the local AI route before the VM agent restarted has a live route after it: the
// resumed coding agent gets a new listener and the stand-in, and the listener of the agent that
// ended is gone, so no stale address stays in use.
func TestAResumedChatGetsALiveLocalAIRoute(t *testing.T) {
	vm := newAIRouteVM(t, true)
	before := vm.startAgent("success")
	vm.startChat(before, "session")
	waitUntil(t, func() bool { return vm.listed(before, "session") == "ready" }, "the first start")
	oldBase := vm.assertRouted(t)

	before.StopAllWorkspacesAndSessions()
	if _, err := callAI(oldBase, samtools.AIStandInKey); err == nil {
		t.Fatal("the ended agent's listener still answers")
	}

	after := vm.startAgent("success")
	resumeAndWait(t, after)
	waitUntil(t, func() bool { return vm.listed(after, "session") == "ready" }, "the resumed chat")
	if vm.startCount() != 2 {
		t.Fatalf("%d coding agent starts, want 2", vm.startCount())
	}
	if session, _ := after.agentSessions.Get("ws", "session"); session.AcpSessionID != "fixture-provider-session" {
		t.Fatalf("the chat came back as another conversation: %+v", session)
	}
	newBase := vm.assertRouted(t)
	if newBase == oldBase {
		t.Fatal("the resumed agent was given the ended agent's address")
	}
	vm.mu.Lock()
	defer vm.mu.Unlock()
	for _, credential := range vm.upstream {
		if credential != "token" {
			t.Fatalf("an AI call reached the proxy with %q", credential)
		}
	}
}

// Control: a chat with the person's own key never had the route and does not get one on resume;
// its agent keeps the key and address the agent-key callback returned.
func TestAResumedChatWithItsOwnKeyGetsNoLocalAIRoute(t *testing.T) {
	vm := newAIRouteVM(t, false)
	before := vm.startAgent("success")
	vm.startChat(before, "session")
	waitUntil(t, func() bool { return vm.listed(before, "session") == "ready" }, "the first start")
	before.StopAllWorkspacesAndSessions()

	after := vm.startAgent("success")
	resumeAndWait(t, after)
	waitUntil(t, func() bool { return vm.listed(after, "session") == "ready" }, "the resumed chat")
	if vm.startCount() != 2 {
		t.Fatalf("%d coding agent starts, want 2", vm.startCount())
	}
	env := vm.lastAgentEnv(t)
	if env["ANTHROPIC_AUTH_TOKEN"] == samtools.AIStandInKey || strings.HasPrefix(env["ANTHROPIC_BASE_URL"], "http://127.0.0.1:") {
		t.Fatalf("a chat with its own key was routed locally (base %q)", env["ANTHROPIC_BASE_URL"])
	}
	if env["ANTHROPIC_API_KEY"] != "test-only" { // liveness: the agent did get its own key
		t.Fatal("the resumed agent was not given the person's own key")
	}
	if after.sessionHosts["ws:session"] == nil {
		t.Fatal("the resumed chat has no agent host")
	}
}
