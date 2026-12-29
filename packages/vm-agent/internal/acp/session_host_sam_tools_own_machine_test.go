package acp

import (
	"context"
	"strings"
	"testing"

	"github.com/workspace/vm-agent/internal/samtools"
)

// An own Linux machine starts its agent with no container and with SAM's entry a stand-in at a loopback
// address, and its machine service offers no AI route. Such a start must get exactly what it got before:
// no proxy exemption of its own (the agent inherits this process's) and the Codex config with no local
// SAM tools or AI address in it, for Claude Code and for Codex alike. Own Linux machines get their
// exemption in their own change, with their own proof.
func TestSamToolsProxy_OwnLinuxStartKeepsItsEarlierEnvironment(t *testing.T) {
	for _, agentType := range []string{"claude-code", "openai-codex"} {
		t.Run(agentType, func(t *testing.T) {
			startup, settings := startOwnMachineAgent(t, agentType, false)
			for _, kv := range startup.envVars {
				if name, _, _ := strings.Cut(kv, "="); strings.EqualFold(name, "NO_PROXY") {
					t.Fatalf("an own machine start set its own proxy exemption: %q", kv)
				}
			}

			assertCodexConfigUnchanged(t, agentType, startup, settings)
		})
	}
}

// An own Mac whose machine service offers the AI route (MachineAIRoute) calls loopback addresses SAM
// serves for it, so loopback is exempt from a configured proxy, next to the exemptions the agent would
// have inherited. A plain own key is used: it asks for no route, which is the divergence between the
// signal (the service offers a route) and the condition (this start calls one), and the exemption is
// still harmless there. The Codex config stays as on main: SAM tools come from config.toml.
func TestSamToolsProxy_OwnMacStartExemptsLoopback(t *testing.T) {
	for _, agentType := range []string{"claude-code", "openai-codex"} {
		t.Run(agentType, func(t *testing.T) {
			startup, settings := startOwnMachineAgent(t, agentType, true)
			var exempt string
			for _, kv := range startup.envVars {
				if name, value, _ := strings.Cut(kv, "="); name == "NO_PROXY" {
					exempt = value
				}
			}
			if exempt != "a.example,127.0.0.1,localhost" {
				t.Fatalf("own Mac NO_PROXY = %q, want the inherited exemption plus loopback", exempt)
			}
			assertCodexConfigUnchanged(t, agentType, startup, settings)
		})
	}
}

// startOwnMachineAgent starts an agent through the real start on an own machine: no container and SAM's
// entry a stand-in at a loopback address. mac sets the machine service's AI route offer, as on a Mac slot.
func startOwnMachineAgent(t *testing.T, agentType string, mac bool) (*agentStartup, *agentSettingsPayload) {
	t.Helper()
	t.Setenv("HOME", t.TempDir())
	t.Setenv("NO_PROXY", "a.example")
	t.Setenv("no_proxy", "")
	f := newSamToolsFixture(t, func(c *SamToolsConfig) { c.Enabled = false })
	f.host.config.ContainerResolver = nil // own machine: no devcontainer
	f.host.config.VerifyCodexRuntime = func(context.Context, agentCommandInfo) error { return nil }
	if mac {
		f.host.config.SamTools.MachineAIRoute = func(context.Context, samtools.MachineRouteRequest) (samtools.MachineRouteGrant, error) {
			t.Fatal("a plain own key asked the machine service for a route")
			return samtools.MachineRouteGrant{}, nil
		}
	}
	loopback := "http://127.0.0.1:41234/mcp"
	f.host.SetMcpServers([]McpServerEntry{{Name: SamMcpServerName, URL: loopback, Token: SamToolsStandInPrefix + "abc"}})

	settings := &agentSettingsPayload{}
	f.host.agentType = agentType
	if err := f.host.startSelectedAgent(context.Background(), agentType,
		&agentCredential{credential: "fixture-api-key", credentialKind: "api-key"},
		settings, "", false); err != nil {
		t.Fatalf("agent start failed: %v", err)
	}
	startup := f.lastStartup(t)
	if startup.containerID != "" {
		t.Fatalf("fixture is not an own machine: container %q", startup.containerID)
	}
	// Liveness: the start did pick up the local entry, so the checks that follow are not vacuous.
	if !containsEnv(startup.envVars, SamToolsURLEnvVar+"="+loopback) {
		t.Fatalf("the agent did not start with the loopback SAM tools address")
	}
	return startup, settings
}

// assertCodexConfigUnchanged checks a Codex start got the Codex config with no local SAM tools or AI
// address in it, and a Claude Code start got none.
func assertCodexConfigUnchanged(t *testing.T, agentType string, startup *agentStartup, settings *agentSettingsPayload) {
	t.Helper()
	var codexConfig string
	for _, kv := range startup.envVars {
		if strings.HasPrefix(kv, "CODEX_CONFIG=") {
			codexConfig = kv
		}
	}
	if agentType != "openai-codex" {
		if codexConfig != "" {
			t.Fatalf("Claude Code start got a Codex config: %s", codexConfig)
		}
		return
	}
	want, err := buildCodexACPManagedConfigEnv(settings, codexLocalRoutes{})
	if err != nil {
		t.Fatal(err)
	}
	if codexConfig != want {
		t.Fatalf("own machine Codex config changed:\n got %s\nwant %s", codexConfig, want)
	}
}

// An Instant Codex start takes the internal-name branch of both decisions: its Codex config names the
// internal SAM tools address (with no token), and the internal name is exempt from a configured proxy.
// Own machines (above) have no container and no internal address, so they take neither.
func TestSamToolsProxy_InstantCodexConfigNamesTheInternalAddress(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	t.Setenv("NO_PROXY", "")
	t.Setenv("no_proxy", "")
	f := newSamToolsFixture(t, func(c *SamToolsConfig) { c.Enabled = false })
	f.host.config.ContainerResolver = nil // Instant: the agent runs in this container
	f.host.config.VerifyCodexRuntime = func(context.Context, agentCommandInfo) error { return nil }
	standIn := SamToolsStandInPrefix + "internal"
	f.host.SetMcpServers([]McpServerEntry{{Name: SamMcpServerName, URL: instantSamToolsURL, Token: standIn}})

	settings := &agentSettingsPayload{}
	f.host.agentType = "openai-codex"
	if err := f.host.startSelectedAgent(context.Background(), "openai-codex",
		&agentCredential{credential: "fixture-api-key", credentialKind: "api-key"}, settings, "", false); err != nil {
		t.Fatalf("agent start failed: %v", err)
	}
	startup := f.lastStartup(t)
	want, err := buildCodexACPManagedConfigEnv(settings, codexLocalRoutes{samToolsURL: instantSamToolsURL})
	if err != nil {
		t.Fatal(err)
	}
	if !containsEnv(startup.envVars, want) {
		t.Fatalf("Instant Codex config does not name the internal address; want %s", want)
	}
	exempt := false
	for _, kv := range startup.envVars {
		if strings.Contains(kv, standIn) {
			t.Fatal("the stand-in reached the agent's environment")
		}
		if name, value, _ := strings.Cut(kv, "="); name == "NO_PROXY" {
			exempt = value == SamToolsInternalHost
		}
	}
	if !exempt {
		t.Fatalf("%s is not exempt from a configured proxy", SamToolsInternalHost)
	}
}
