package server

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/bootstrap"
	"github.com/workspace/vm-agent/internal/config"
)

// impostor listens on a loopback port the way another chat on the same Mac can, while this chat's
// agent restarts, and counts whatever connects to it.
type impostor struct {
	port        int
	connections atomic.Int32
	withBearer  atomic.Int32
}

func startImpostor(t *testing.T) *impostor {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	imp := &impostor{port: listener.Addr().(*net.TCPAddr).Port}
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			imp.connections.Add(1)
			go func() {
				defer conn.Close()
				_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
				req, err := http.ReadRequest(bufio.NewReader(conn))
				if err == nil && req.Header.Get("Authorization") != "" {
					imp.withBearer.Add(1)
				}
				_, _ = conn.Write([]byte("HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\n\r\n"))
			}()
		}
	}()
	return imp
}

// startMacChatAgent starts the agent's real main listener as a Mac chat gets it: config.Socket in the
// chat's run folder, and VM_AGENT_PORT still naming the port the chat used to listen on.
func startMacChatAgent(t *testing.T, workspaceID string, port int) (*Server, *atomic.Int32) {
	t.Helper()
	return startLocalAgent(t, workspaceID, port, true)
}

// startLocalAgent starts the agent's real main listener: on a socket in a closed run folder when
// withSocket is set, as a Mac chat's agent; otherwise on its loopback port, as every other agent.
func startLocalAgent(t *testing.T, workspaceID string, port int, withSocket bool) (*Server, *atomic.Int32) {
	t.Helper()
	var mints atomic.Int32
	controlPlane := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mints.Add(1)
		if r.URL.Path != "/api/workspaces/"+workspaceID+"/git-token" || r.Header.Get("Authorization") != "Bearer callback-token" {
			t.Errorf("unexpected control plane request %s %s", r.Method, r.URL.Path)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"token":"fresh-token","expiresAt":"2099-01-01T00:00:00Z"}`))
	}))
	t.Cleanup(controlPlane.Close)

	// The run folder: closed to every other user, as the machine service makes it (slots.go start).
	// Short, because a socket path has to fit in sun_path.
	run, err := os.MkdirTemp("", "sam-run")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(run) })
	if err := os.Chmod(run, 0o700); err != nil {
		t.Fatal(err)
	}
	socket := ""
	if withSocket {
		socket = filepath.Join(run, "local.sock")
	}
	agent := &Server{config: &config.Config{
		Port:                 port,
		Host:                 "127.0.0.1",
		Socket:               socket,
		ControlPlaneURL:      controlPlane.URL,
		WorkspaceID:          workspaceID,
		CallbackToken:        "callback-token",
		GitCredentialTimeout: 5 * time.Second,
	}}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /git-credential", agent.handleGitCredential)
	agent.buildHTTPServers(mux)
	// The agent's own start: serveListeners picks the listener from the configuration.
	go func() { _ = agent.serveListeners() }()
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = agent.shutdownListeners(ctx)
	})
	deadline := time.Now().Add(5 * time.Second)
	for {
		network, address := "unix", socket
		if !withSocket {
			network, address = "tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(port))
		}
		conn, err := net.Dial(network, address)
		if err == nil {
			_ = conn.Close()
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("the agent never listened on %s %s: %v", network, address, err)
		}
		time.Sleep(10 * time.Millisecond)
	}
	return agent, &mints
}

// The live finding on a Mac: another chat took this chat's agent port while the agent restarted,
// and this chat's git helper sent its bearer there. Through the helper the agent really installs and
// its real listener, the helper must reach its own agent and send the impostor nothing.
func TestMacChatGitHelperNeverSendsItsBearerToWhoeverHoldsTheAgentPort(t *testing.T) {
	const workspaceID = "ws-mac-socket"
	lockStandaloneExchange(t, workspaceID)
	imp := startImpostor(t)
	agent, mints := startMacChatAgent(t, workspaceID, imp.port)
	t.Cleanup(func() { _ = bootstrap.RemoveCredentialHelperFromHost(workspaceID) })

	helper := filepath.Join(t.TempDir(), "git-credential-sam")
	if err := installStandaloneGitCredentialExchange(helper, workspaceID, 5*time.Second, agentEndpointOf(agent.config)); err != nil {
		t.Fatalf("install helper: %v", err)
	}
	cmd := exec.Command("/bin/sh", helper, "get")
	cmd.Stdin = strings.NewReader("protocol=https\nhost=github.com\n\n")
	// What a Mac chat's processes see: their workspace, the port number the machine still sets, and an
	// endpoint variable a shared project setting could carry.
	cmd.Env = hermeticEnv("SAM_WORKSPACE_ID="+workspaceID, "VM_AGENT_PORT="+strconv.Itoa(imp.port),
		"SAM_GIT_CREDENTIAL_ENDPOINT=http://127.0.0.1:"+strconv.Itoa(imp.port)+"/git-credential")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("helper: %v (%q)", err, out)
	}

	if got := imp.connections.Load(); got != 0 {
		t.Fatalf("the helper connected %d times to the chat holding the agent port (%d with a bearer)", got, imp.withBearer.Load())
	}
	if !strings.Contains(string(out), "password=fresh-token") || mints.Load() != 1 {
		t.Fatalf("the helper did not get its credential from its own agent: %q, mints=%d", out, mints.Load())
	}
}

// The listener asks the kernel who connects. Another user is closed before a byte is read; the
// chat's own user is served.
func TestAgentSocketClosesCallersThatAreNotTheChatsUser(t *testing.T) {
	path := filepath.Join(shortTempDir(t), "local.sock")
	listener, err := listenOnLocalSocket(path)
	if err != nil {
		t.Fatal(err)
	}
	own := listener.(*ownUserListener)
	var stranger atomic.Bool
	real := own.peerUser
	own.peerUser = func(conn *net.UnixConn) (int, error) {
		if stranger.Load() {
			return own.user + 1, nil
		}
		return real(conn)
	}
	served := atomic.Int32{}
	server := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		served.Add(1)
		_, _ = fmt.Fprint(w, "ok")
	})}
	go func() { _ = server.Serve(listener) }()
	t.Cleanup(func() { _ = server.Close() })

	ask := func() (string, error) {
		client := &http.Client{Timeout: 3 * time.Second, Transport: &http.Transport{
			DisableKeepAlives: true,
			Dial:              func(string, string) (net.Conn, error) { return net.Dial("unix", path) },
		}}
		resp, err := client.Get("http://localhost/")
		if err != nil {
			return "", err
		}
		defer resp.Body.Close()
		return resp.Status, nil
	}

	stranger.Store(true)
	if status, err := ask(); err == nil {
		t.Fatalf("another user was answered: %s", status)
	}
	stranger.Store(false)
	if status, err := ask(); err != nil || status != "200 OK" {
		t.Fatalf("the chat's own user was refused: %q, %v", status, err)
	}
	if served.Load() != 1 {
		t.Fatalf("handler ran %d times, want only for the chat's own user", served.Load())
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatalf("stat socket: %v", err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("socket mode = %v; want 0600", info.Mode().Perm())
	}
}

// A request that a SAM proxy relayed keeps losing the helper bearer's trust, also over the socket.
func TestAgentSocketDoesNotTrustRelayedRequests(t *testing.T) {
	r := httptest.NewRequest(http.MethodGet, "/git-credential", nil)
	r = r.WithContext(markLocalSocketContext(r))
	if !isDirectLocalGitCredentialExchange(r) {
		t.Fatal("a request on the agent's own socket must count as local")
	}
	r.Header.Set("X-Forwarded-Host", "ws-1.example.com")
	if isDirectLocalGitCredentialExchange(r) {
		t.Fatal("a relayed request on the socket must not count as local")
	}
}

// The helper has no fallback address: without its agent's socket or port it cannot be written.
func TestStandaloneGitCredentialHelperNeedsItsAgentsAddress(t *testing.T) {
	if _, err := renderStandaloneGitCredentialHelperScript(time.Second, testStandaloneGitCredentialExchangeToken, agentEndpoint{}); err == nil {
		t.Fatal("a helper without its agent's address was rendered")
	}
	script, err := renderStandaloneGitCredentialHelperScript(time.Second, testStandaloneGitCredentialExchangeToken, agentEndpoint{socket: "/opt/sam/chats/3/run/local.sock", port: 18206})
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(script, "VM_AGENT_PORT") || strings.Contains(script, "8080") || strings.Contains(script, "18206") {
		t.Fatalf("the helper still names a port: %s", script)
	}
	if !strings.Contains(script, "socket='/opt/sam/chats/3/run/local.sock'") {
		t.Fatalf("the helper does not name its agent's socket: %s", script)
	}
}

func markLocalSocketContext(r *http.Request) context.Context {
	var captured *http.Request
	markLocalSocket(http.HandlerFunc(func(_ http.ResponseWriter, inner *http.Request) { captured = inner })).
		ServeHTTP(httptest.NewRecorder(), r)
	return captured.Context()
}

func shortTempDir(t *testing.T) string {
	t.Helper()
	dir, err := os.MkdirTemp("", "sam-sock")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	return dir
}

// An older agent's helper names a port. If the new one cannot be written, the old one must not stay
// behind for git to keep using.
func TestAHelperThatCannotBeRewrittenIsRemoved(t *testing.T) {
	const workspaceID = "ws-mac-rewrite"
	lockStandaloneExchange(t, workspaceID)
	t.Cleanup(func() { _ = bootstrap.RemoveCredentialHelperFromHost(workspaceID) })
	helper := filepath.Join(t.TempDir(), "git-credential-sam")
	if err := installStandaloneGitCredentialExchange(helper, workspaceID, 5*time.Second, agentEndpoint{port: 18200}); err != nil {
		t.Fatalf("install the older helper: %v", err)
	}
	if _, err := os.Stat(helper); err != nil {
		t.Fatalf("the older helper was not written: %v", err)
	}

	if err := installStandaloneGitCredentialExchange(helper, workspaceID, 5*time.Second, agentEndpoint{}); err == nil {
		t.Fatal("a helper with no address to its agent was installed")
	}
	if _, err := os.Stat(helper); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("the older helper is still there after a failed rewrite: %v", err)
	}
}

// The agent's start installs the helper (ConfigureStandaloneGitCredentialHelper); the helper git then
// runs must reach this chat's own agent and nothing that holds its old port.
func TestTheHelperTheAgentInstallsAtStartReachesItsSocket(t *testing.T) {
	const workspaceID = "ws-mac-start"
	lockStandaloneExchange(t, workspaceID)
	imp := startImpostor(t)
	agent, mints := startMacChatAgent(t, workspaceID, imp.port)
	t.Cleanup(func() { _ = bootstrap.RemoveCredentialHelperFromHost(workspaceID) })
	gitConfig := t.TempDir()
	system, global := filepath.Join(gitConfig, "system"), filepath.Join(gitConfig, "global")
	t.Setenv("GIT_CONFIG_SYSTEM", system)
	t.Setenv("GIT_CONFIG_GLOBAL", global)
	agent.config.GitCredentialHelperPath = filepath.Join(t.TempDir(), "git-credential-sam")

	ConfigureStandaloneGitCredentialHelper(agent.config)

	out, err := exec.Command(standaloneGitBinaryPath, "config", "--file", system, "credential.helper").Output()
	if err != nil {
		t.Fatalf("git has no credential helper after the agent's start: %v", err)
	}
	helper := strings.TrimSpace(string(out))
	if helper != agent.config.GitCredentialHelperPath {
		t.Fatalf("credential.helper = %q, want %q", helper, agent.config.GitCredentialHelperPath)
	}
	got := gitCredentialFill(t, system, global, workspaceID, "VM_AGENT_PORT="+strconv.Itoa(imp.port))
	if n := imp.connections.Load(); n != 0 {
		t.Fatalf("the helper connected %d times to the chat holding the agent port", n)
	}
	if !strings.Contains(string(got), "password=fresh-token") || mints.Load() != 1 {
		t.Fatalf("git did not get its credential from the chat's own agent: %q, mints=%d", got, mints.Load())
	}
}

// gitCredentialFill asks git for a github.com credential the way git does before a fetch or push,
// through the helper git's system config names, and returns git's answer.
func gitCredentialFill(t *testing.T, system, global, workspaceID string, extraEnv ...string) string {
	t.Helper()
	cmd := exec.Command(standaloneGitBinaryPath, "credential", "fill")
	cmd.Stdin = strings.NewReader("protocol=https\nhost=github.com\n\n")
	env := append([]string{"SAM_WORKSPACE_ID=" + workspaceID, "GIT_CONFIG_SYSTEM=" + system,
		"GIT_CONFIG_GLOBAL=" + global, "GIT_TERMINAL_PROMPT=0", "GIT_ASKPASS=/bin/false"}, extraEnv...)
	cmd.Env = hermeticEnv(env...)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git credential fill: %v (%q)", err, out)
	}
	return string(out)
}

// An agent with no socket (a rented VM, an own Linux machine, Instant) installs a helper that reaches
// its own loopback port, the one the agent was configured with, with no endpoint override.
func TestTheHelperAnAgentWithoutASocketInstallsReachesItsPort(t *testing.T) {
	const workspaceID = "ws-port-start"
	lockStandaloneExchange(t, workspaceID)
	agent, mints := startLocalAgent(t, workspaceID, freeLoopbackPort(t), false)
	t.Cleanup(func() { _ = bootstrap.RemoveCredentialHelperFromHost(workspaceID) })
	gitConfig := t.TempDir()
	system, global := filepath.Join(gitConfig, "system"), filepath.Join(gitConfig, "global")
	t.Setenv("GIT_CONFIG_SYSTEM", system)
	t.Setenv("GIT_CONFIG_GLOBAL", global)
	agent.config.GitCredentialHelperPath = filepath.Join(t.TempDir(), "git-credential-sam")

	ConfigureStandaloneGitCredentialHelper(agent.config)

	got := gitCredentialFill(t, system, global, workspaceID)
	if !strings.Contains(got, "password=fresh-token") || mints.Load() != 1 {
		t.Fatalf("git did not get its credential from the agent on its port: %q, mints=%d", got, mints.Load())
	}
}
