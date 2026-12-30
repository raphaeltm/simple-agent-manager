package acp

import (
	"context"
	"strings"
	"testing"
)

// An own Linux machine or own Mac starts its agent with no container and with SAM's entry a stand-in at a
// loopback address. This change covers rented VMs and Instant only, so such a start must get exactly what
// it got before: no proxy exemption of its own (the agent inherits this process's) and the Codex config
// with no local SAM tools or AI address in it, for Claude Code and for Codex alike. Own Macs get their
// exemption and Codex entry in their own change, with their own proof.
func TestSamToolsProxy_OwnMachineStartKeepsItsEarlierEnvironment(t *testing.T) {
	for _, agentType := range []string{"claude-code", "openai-codex"} {
		t.Run(agentType, func(t *testing.T) {
			t.Setenv("HOME", t.TempDir())
			t.Setenv("NO_PROXY", "a.example")
			t.Setenv("no_proxy", "")
			f := newSamToolsFixture(t, func(c *SamToolsConfig) { c.Enabled = false })
			f.host.config.ContainerResolver = nil // own machine: no devcontainer
			f.host.config.VerifyCodexRuntime = func(context.Context, agentCommandInfo) error { return nil }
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
			// Liveness: the start did pick up the local entry, so the checks below are not vacuous.
			if !containsEnv(startup.envVars, SamToolsURLEnvVar+"="+loopback) {
				t.Fatalf("the agent did not start with the loopback SAM tools address")
			}

			for _, kv := range startup.envVars {
				if name, _, _ := strings.Cut(kv, "="); strings.EqualFold(name, "NO_PROXY") {
					t.Fatalf("an own machine start set its own proxy exemption: %q", kv)
				}
			}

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
		})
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
