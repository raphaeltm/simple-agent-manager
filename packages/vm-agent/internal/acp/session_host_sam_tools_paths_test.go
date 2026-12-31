package acp

import (
	"context"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// A woken chat and a chat whose VM agent restarted both get a new SessionHost that restores the
// conversation (RestoreAgent); a crashed or stopped agent is restarted by the process monitor. Both
// must come up with a listener that answers at the address the agent was given, and the relay guard
// must refuse that same port. Driven through RestoreAgent and the real monitor restart
// (StopProcessForPromptCancel), not by calling the start function again.
func TestSamToolsProxy_RestoreAndMonitorRestartKeepALiveListener(t *testing.T) {
	installFakeAgentBinary(t, "claude-agent-acp")
	cp := newRestartControlPlane(t)
	f := newSamToolsFixture(t, nil)
	f.host.config.ControlPlaneURL = cp.server.URL
	f.host.config.CallbackToken = "fixture-callback-token"
	f.host.config.ProjectID = "project-sam-tools"
	f.host.config.NodeID = "node-sam-tools"
	f.host.config.HTTPClient = cp.server.Client()
	f.host.config.ProcessLauncher = stubProcessLauncher{}
	f.host.config.PreviousAcpSessionID = "fixture-session"
	f.host.config.PreviousAgentType = "claude-code"

	// The restore request ends once the agent is up; the listener must not depend on it.
	requestCtx, cancelRequest := context.WithCancel(context.Background())
	if err := f.host.RestoreAgent(requestCtx, "claude-code"); err != nil {
		cancelRequest()
		t.Fatalf("RestoreAgent: %v", err)
	}
	cancelRequest()

	url := serverNamed(t, f.agent.last(t), SamMcpServerName)["url"].(string)
	assertLiveListener(t, f, url)

	f.host.StopProcessForPromptCancel()
	waitFor(t, 8*time.Second, func() bool { return f.startCount() >= 2 && f.host.Status() == HostReady })

	if again := serverNamed(t, f.agent.last(t), SamMcpServerName)["url"].(string); again != url {
		t.Fatalf("monitor restart changed the address: %q -> %q", url, again)
	}
	assertLiveListener(t, f, url)
	if !containsEnv(f.lastStartup(t).envVars, SamToolsURLEnvVar+"="+url) {
		t.Fatal("restarted process lost its local SAM tools address")
	}
	for _, seen := range f.endpoint.seen() {
		if seen != "Bearer fixture-sam-token" {
			t.Fatal("a call reached SAM without the chat's token")
		}
	}
}

func assertLiveListener(t *testing.T, f *samToolsFixture, url string) {
	t.Helper()
	if port := urlPort(t, url); port != f.host.SamToolsProxyPort() {
		t.Fatalf("agent calls port %d, relay guard refuses port %d", port, f.host.SamToolsProxyPort())
	}
	if status := callMcp(t, url); status != http.StatusOK {
		t.Fatalf("call through %s: status %d", url, status)
	}
}

// Vibe reads SAM tools from ~/.vibe/config.toml and has no variable indirection for headers, so a
// direct start writes the token into the file. Proxied, the file names the local address and holds
// no token.
func TestSamToolsProxy_VibeConfigHasNoTokenWhenProxied(t *testing.T) {
	for _, tc := range []struct {
		name    string
		proxied bool
	}{{"proxied", true}, {"direct control", false}} {
		t.Run(tc.name, func(t *testing.T) {
			f := newSamToolsFixture(t, func(c *SamToolsConfig) { c.Enabled = tc.proxied })
			configPath := installVibeConfigDocker(t)
			f.host.prepareSamToolsProxy(context.Background(), "container-1")
			startup := &agentStartup{containerID: "container-1", settings: &agentSettingsPayload{}}
			if err := f.host.writeAgentStartupConfig(context.Background(), "mistral-vibe", nil, startup); err != nil {
				t.Fatalf("write Vibe config: %v", err)
			}
			data, err := os.ReadFile(configPath)
			if err != nil {
				t.Fatalf("Vibe config was not written: %v", err)
			}
			config := string(data)
			if tc.proxied {
				if strings.Contains(config, "fixture-sam-token") || !strings.Contains(config, "http://127.0.0.1:") {
					t.Fatalf("proxied Vibe config still carries the token or lacks the local address:\n%s", redactFixtureToken(config))
				}
				if !strings.Contains(config, "fixture-custom-token") {
					t.Fatal("control: the user's own MCP server must keep its header")
				}
				return
			}
			if !strings.Contains(config, "fixture-sam-token") || !strings.Contains(config, f.endpoint.URL) {
				t.Fatal("direct Vibe config lost its token")
			}
		})
	}
}

func redactFixtureToken(s string) string {
	return strings.ReplaceAll(s, "fixture-sam-token", "<token>")
}

// installVibeConfigDocker serves the devcontainer's ~/.vibe/config.toml from a host file.
func installVibeConfigDocker(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	configPath := filepath.Join(dir, "vibe-config.toml")
	script := `#!/bin/sh
case " $* " in
  *" id -un "*) exit 1 ;;
  *" printenv HOME "*) printf '/home/testuser\n'; exit 0 ;;
  *" tee /home/testuser/.vibe/config.toml "*) cat > "$FAKE_VIBE_CONFIG"; exit 0 ;;
  *) exit 0 ;;
esac
`
	if err := writeExecFixture(filepath.Join(dir, "docker"), []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	t.Setenv("FAKE_VIBE_CONFIG", configPath)
	return configPath
}

// The agent process is started with `docker exec`: plain variables as -e arguments (visible in the
// host's process table), secret ones through an --env-file. Neither may carry the token when the
// process is proxied. The direct Codex start, which puts SAM_MCP_TOKEN in the environment, is the
// control that proves the check sees a token where one is.
func TestSamToolsProxy_DockerExecCarriesNoTokenWhenProxied(t *testing.T) {
	for _, tc := range []struct {
		name    string
		proxied bool
	}{{"proxied", true}, {"direct control", false}} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			f := newSamToolsFixture(t, func(c *SamToolsConfig) { c.Enabled = tc.proxied })
			installStatefulFakeDocker(t, dir, filepath.Join(dir, "config.toml"))
			f.host.prepareSamToolsProxy(context.Background(), "container-1")
			startup := &agentStartup{containerID: "container-1", settings: &agentSettingsPayload{},
				info: getAgentCommandInfo("openai-codex", "api-key")}
			if err := f.host.writeAgentStartupConfig(context.Background(), "openai-codex", nil, startup); err != nil {
				t.Fatalf("write Codex config: %v", err)
			}
			startup.envVars = f.host.withSamToolsURLEnv(startup.envVars)

			args, envFile, err := buildDockerExecArgs(ProcessConfig{
				ContainerID: startup.containerID, ContainerUser: "testuser", AcpCommand: startup.info.command,
				AcpArgs: startup.info.args, EnvVars: startup.envVars, SecretEnvKeys: startup.secretEnvKey, WorkDir: "/workspace",
			})
			if err != nil {
				t.Fatalf("build docker exec args: %v", err)
			}
			var envFileText string
			if envFile != "" {
				data, readErr := os.ReadFile(envFile)
				removeEnvFile(envFile)
				if readErr != nil {
					t.Fatal(readErr)
				}
				envFileText = string(data)
			}
			everything := strings.Join(args, "\n") + "\n" + envFileText
			hasToken := strings.Contains(everything, "fixture-sam-token")
			if tc.proxied {
				if hasToken {
					t.Fatal("proxied agent's docker exec carries the SAM token")
				}
				if !strings.Contains(strings.Join(args, " "), "-e "+SamToolsURLEnvVar+"=http://127.0.0.1:") {
					t.Fatal("proxied agent's docker exec lacks the local SAM tools address")
				}
				return
			}
			if !hasToken {
				t.Fatal("control: the direct start must carry the token, or this check cannot see one")
			}
		})
	}
}

// The listener opens in the container's namespace and then Confirm checks the container is still the
// one inspected. A container that changed in between gets its listener closed. Code inside the
// container can cause that (restart its own PID 1), so the start never falls back to the token: it
// tries once more in the restarted container's namespace, and withholds SAM tools if that fails too.
// Only a changed container is retried, and only once.
func TestSamToolsProxy_ContainerChangedDuringOpenClosesTheListener(t *testing.T) {
	for _, tc := range []struct {
		name string
		// after runs once each listener is open; n counts listeners opened so far.
		after  func(n int, pid *int, fail *bool)
		reason string // empty: the retry is proxied
		opens  int    // listeners the start opens in total
	}{
		{"replaced once, reopened in the new container", func(n int, pid *int, _ *bool) {
			if n == 1 {
				*pid = os.Getppid()
			}
		}, "", 2},
		{"replaced on every attempt", func(n int, pid *int, _ *bool) {
			if n%2 == 1 {
				*pid = os.Getppid()
			} else {
				*pid = os.Getpid()
			}
		}, samToolsFallbackContainerChanged, 2},
		{"stopped", func(_ int, pid *int, _ *bool) { *pid = 0 }, samToolsFallbackNamespaceUnresolved, 1},
		{"inspect failed", func(_ int, _ *int, fail *bool) { *fail = true }, samToolsFallbackNamespaceUnresolved, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var mu sync.Mutex
			pid, fail := os.Getpid(), false
			var opened []net.Listener
			f := newSamToolsFixture(t, func(c *SamToolsConfig) {
				c.Inspector = func(context.Context, string) (int, error) {
					mu.Lock()
					defer mu.Unlock()
					if fail {
						return 0, context.DeadlineExceeded
					}
					return pid, nil
				}
				c.Proxy.Listen = func(string, int) (net.Listener, error) {
					l, err := net.Listen("tcp", "127.0.0.1:0")
					mu.Lock()
					opened = append(opened, l)
					tc.after(len(opened), &pid, &fail)
					mu.Unlock()
					return l, err
				}
			})
			f.start(t, "")

			if len(opened) != tc.opens {
				t.Fatalf("listeners opened = %d, want %d", len(opened), tc.opens)
			}
			discarded := opened
			if tc.reason == "" {
				discarded = opened[:len(opened)-1] // the last one serves
			}
			for i, l := range discarded {
				if conn, err := net.Dial("tcp", l.Addr().String()); err == nil {
					conn.Close()
					t.Fatalf("listener %d, opened in a changed container, still accepts connections", i+1)
				}
			}
			if tc.reason != "" {
				f.assertWithheld(t, tc.reason)
				return
			}
			want := "http://" + opened[1].Addr().String() + "/mcp"
			if got := serverNamed(t, f.agent.last(t), SamMcpServerName)["url"]; got != want {
				t.Fatalf("agent's SAM tools URL = %v, want the retry's listener %s", got, want)
			}
			if f.host.SamToolsProxyPort() != opened[1].Addr().(*net.TCPAddr).Port {
				t.Fatal("relay guard does not name the retry's listener")
			}
			f.assertNoProxyWarning(t)
		})
	}
}

func (f *samToolsFixture) assertNoProxyWarning(t *testing.T) {
	t.Helper()
	for _, r := range f.reporter.reports {
		// This fixture has no real container filesystem. An independent
		// state-check warning must not be mistaken for a proxy fallback.
		if r.level == "warn" && strings.HasPrefix(r.message, "SAM tools proxy") {
			t.Fatalf("a start proxied on retry reported %+v", r)
		}
	}
}
