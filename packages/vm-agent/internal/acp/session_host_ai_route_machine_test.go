package acp

import (
	"context"
	"errors"
	"net/http"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/samtools"
)

const (
	fixtureMachineKey     = "fixture-machine-chat-key"
	fixtureMachineSegment = "fixture-machine-chat-segment"
)

// fakeMachine stands in for the machine service's route (internal/machine/sam_tools_ai.go): it opens a
// real listener that admits the chat's own key and segment and adds the workspace credential, or,
// when down, refuses the way the machine service does.
type fakeMachine struct {
	t         *testing.T
	transport http.RoundTripper
	renewal   string // SAM's Codex renewal address
	down      bool
	mu        sync.Mutex
	requests  []samtools.MachineRouteRequest
}

func (m *fakeMachine) route(_ context.Context, req samtools.MachineRouteRequest) (samtools.MachineRouteGrant, error) {
	m.mu.Lock()
	m.requests = append(m.requests, req)
	m.mu.Unlock()
	if m.down {
		return samtools.MachineRouteGrant{}, &samtools.MachineRouteRefusal{Status: http.StatusConflict, Reason: samtools.MachineRouteChatNotOpen}
	}
	cfg := samtools.Config{Transport: m.transport, ReadHeaderTimeout: 5 * time.Second}
	cfg.AI = func() (string, string, bool) { return req.Base, fixtureCallbackToken, req.Base != "" }
	cfg.CodexRefresh = func() (string, string, bool) {
		return m.renewal, fixtureCallbackToken, req.Use == samtools.MachineRouteCodexRenewal
	}
	cfg.AIAdmit = func(r *http.Request) error {
		if segment, ok := strings.CutPrefix(r.URL.Path, samtools.CodexRefreshPath+"/"); ok && segment == fixtureMachineSegment {
			return nil
		}
		if r.Header.Get("Authorization") == "Bearer "+fixtureMachineKey || r.Header.Get("X-Api-Key") == fixtureMachineKey {
			return nil
		}
		return errors.New("not this chat's")
	}
	proxy, err := samtools.Open(cfg, samtools.ContainerNamespace{}, func() (string, string, bool) { return "", "", false })
	if err != nil {
		m.t.Fatal(err)
	}
	m.t.Cleanup(func() { _ = proxy.Close() })
	if req.Use == samtools.MachineRouteCodexRenewal {
		return samtools.MachineRouteGrant{URL: proxy.CodexRefreshURLAt(fixtureMachineSegment)}, nil
	}
	url, err := proxy.AIBaseURL(req.Base)
	return samtools.MachineRouteGrant{URL: url, Key: fixtureMachineKey}, err
}

func (m *fakeMachine) asked() []samtools.MachineRouteRequest {
	m.mu.Lock()
	defer m.mu.Unlock()
	return append([]samtools.MachineRouteRequest(nil), m.requests...)
}

// machineCase is one row of the own-machine table: a start's sign-in, and what proves it.
type machineCase struct {
	name, agentType, use string // use: the machine route asked for, "" when none is
	cred                 func(api string) *agentCredential
	// keyEnv, baseEnv and callPath reach a model call; renews marks a Codex subscription.
	keyEnv, baseEnv, callPath string
	renews                    bool
	refusal                   string // the report of a refused start
}

func machineCases() []machineCase {
	sam, own := aiHarnesses[0], ownKeyHarnesses[0]
	return []machineCase{
		{name: "SAM AI proxy mode", agentType: sam.agentType, use: samtools.MachineRouteModels,
			keyEnv: sam.keyEnv, baseEnv: sam.baseEnv, callPath: sam.callPath, refusal: aiRouteRefusedReport,
			cred: func(api string) *agentCredential {
				return &agentCredential{credential: "__platform_proxy__", credentialKind: "api-key", inferenceConfig: &inferenceConfig{
					Provider: sam.provider, BaseURL: api + sam.basePath, Model: "fixture-model", APIKeySource: "callback-token"}}
			}},
		{name: "Codex subscription", agentType: "openai-codex", use: samtools.MachineRouteCodexRenewal, renews: true,
			cred: func(string) *agentCredential {
				return &agentCredential{credential: fixtureSignIn, credentialKind: "oauth-token"}
			}},
		{name: "own key at a custom address", agentType: own.agentType, use: samtools.MachineRouteOwnKey,
			keyEnv: own.keyEnv, baseEnv: own.baseEnv, callPath: own.callPath, refusal: aiRouteOwnKeyRefuseReport,
			cred: func(api string) *agentCredential {
				return &agentCredential{credential: "__sam_proxy__", credentialKind: "api-key", inferenceConfig: &inferenceConfig{
					Provider: own.provider, BaseURL: api + own.basePath, Model: "fixture-model", APIKeySource: "callback-token"}}
			}},
		{name: "plain own key", agentType: "claude-code", keyEnv: "ANTHROPIC_API_KEY",
			cred: func(string) *agentCredential {
				return &agentCredential{credential: "own-key", credentialKind: "api-key"}
			}},
	}
}

// machineFixture is a standalone start on a person's own machine whose service offers the route.
type machineFixture struct {
	*aiRouteFixture
	machine  *fakeMachine
	messages *mockMessageReporter
	api      string
	reached  func() int
}

func newMachineFixture(t *testing.T, c machineCase, down bool) *machineFixture {
	t.Helper()
	t.Setenv("CODEX_HOME", t.TempDir())
	t.Setenv("HOME", t.TempDir())
	f := &machineFixture{messages: &mockMessageReporter{}}
	// SAM AI proxy mode authenticates with a header; an own key at a custom address and a Codex
	// renewal carry the credential in the address. Each control plane accepts only its own way.
	if c.use == samtools.MachineRouteModels || c.use == "" {
		f.aiRouteFixture = newAIRouteFixture(t, nil)
		f.api, f.reached = f.cp.URL, f.cp.aiCalls
		f.machine = &fakeMachine{t: t, transport: f.cp.Client().Transport, down: down}
	} else {
		own := newOwnSignInFixture(t, nil)
		f.aiRouteFixture = own.aiRouteFixture
		f.api = own.sam.URL
		f.reached = func() int { own.sam.mu.Lock(); defer own.sam.mu.Unlock(); return len(own.sam.calls) }
		f.machine = &fakeMachine{t: t, transport: own.sam.Client().Transport, renewal: own.sam.URL + codexSignInPath, down: down}
	}
	f.host.config.ContainerResolver = nil
	f.host.config.SamTools.MachineAIRoute = f.machine.route
	f.host.config.MessageReporter = f.messages
	// SAM's own Codex runtime runs in a container only; standalone Codex is the stock adapter.
	f.host.config.RuntimeAssetsProvider = func(context.Context) (RuntimeAssets, error) {
		return RuntimeAssets{EnvVars: []RuntimeEnvVar{{Key: codexC2CandidateEnv, Value: "0"}}}, nil
	}
	return f
}

func (f *machineFixture) outcomes(outcome string) []lifecycleReport {
	var out []lifecycleReport
	for _, r := range f.reporter.reports {
		if r.context["outcome"] == outcome {
			out = append(out, r)
		}
	}
	return out
}

func (f *machineFixture) systemMessages() []string {
	f.messages.mu.Lock()
	defer f.messages.mu.Unlock()
	var out []string
	for _, m := range f.messages.messages {
		if m.Role == "system" {
			out = append(out, m.Content)
		}
	}
	return out
}

// Every sign-in on a person's own machine, with the machine service's route up and down, through the
// real start. The workspace credential never reaches the agent process; with the route up each call
// reaches SAM with it, and with the route down SAM AI proxy mode and an own key at a custom address
// refuse the start, and a Codex subscription starts without renewal and the chat says why.
func TestMachineAIRoute_EverySignInWithTheRouteUpAndDown(t *testing.T) {
	for _, c := range machineCases() {
		for _, down := range []bool{false, true} {
			name := c.name + "/route up"
			if down {
				name = c.name + "/route down"
			}
			t.Run(name, func(t *testing.T) {
				f := newMachineFixture(t, c, down)
				err := f.startAgentAs(c.agentType, c.cred(f.api))
				if strings.Contains(errString(err), fixtureCallbackToken) {
					t.Fatal("the start error shows the workspace credential")
				}
				if n := len(f.outcomes("direct")); n != 0 {
					t.Fatalf("%d starts were handed the workspace credential", n)
				}
				asked := f.machine.asked()
				if c.use == "" {
					f.assertPlainOwnKey(t, err, asked)
					return
				}
				if len(asked) != 1 || asked[0].Use != c.use || asked[0].SessionID != f.host.config.SessionID {
					t.Fatalf("machine route requests = %+v, want one %q for this chat", asked, c.use)
				}
				switch {
				case c.refusal != "" && down:
					f.assertRefused(t, err, aiRouteMachineUnavailable, machineRouteAdvice)
					if refused := f.outcomes("refused"); refused[0].message != c.refusal || refused[0].context["runtime"] != "standalone" {
						t.Fatalf("refusal = %+v, want %q on a standalone runtime", refused[0], c.refusal)
					}
				case c.renews && down:
					f.assertRenewalUnavailable(t, err)
				default:
					f.assertRouted(t, err, c)
				}
			})
		}
	}
}

func errString(err error) string {
	if err == nil {
		return ""
	}
	return err.Error()
}

func (f *machineFixture) assertPlainOwnKey(t *testing.T, err error, asked []samtools.MachineRouteRequest) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
	if len(asked) != 0 {
		t.Fatal("a plain own key asked the machine service for a route")
	}
	if envValue(f.lastStartup(t).envVars, "ANTHROPIC_API_KEY") != "own-key" || envValue(f.lastStartup(t).envVars, "ANTHROPIC_BASE_URL") != "" {
		t.Fatal("a plain own key is not configured as it always was")
	}
	for _, r := range f.reporter.reports {
		if r.context["outcome"] != nil {
			t.Fatalf("a plain own key got an AI route record: %+v", r)
		}
	}
	if len(f.systemMessages()) != 0 {
		t.Fatalf("a plain own key was announced: %q", f.systemMessages())
	}
}

func (f *machineFixture) assertRouted(t *testing.T, err error, c machineCase) {
	t.Helper()
	if err != nil {
		t.Fatalf("start: %v", err)
	}
	env := f.lastStartup(t).envVars
	if strings.Contains(f.agentView(t), fixtureCallbackToken) {
		t.Fatal("the agent process holds the workspace credential")
	}
	// The route is a loopback address, which a proxy the person configured could not reach.
	exempt := strings.Split(envValue(env, "NO_PROXY"), ",")
	if !slices.Contains(exempt, "127.0.0.1") || !slices.Contains(exempt, "localhost") {
		t.Fatalf("a routed start does not exempt loopback from a proxy: NO_PROXY=%q", envValue(env, "NO_PROXY"))
	}
	client := &http.Client{Timeout: 10 * time.Second}
	if c.renews {
		address := envValue(env, refreshEnv)
		if !strings.HasPrefix(address, "http://127.0.0.1:") || !strings.HasSuffix(address, "/"+fixtureMachineSegment) {
			t.Fatal("Codex does not renew through the machine service's local route")
		}
		if status, body := postJSON(t, client, address); status != http.StatusOK || body != renewedSignIn {
			t.Fatalf("renewal through the route = %d %q", status, body)
		}
	} else {
		if envValue(env, c.keyEnv) != fixtureMachineKey || !strings.HasPrefix(envValue(env, c.baseEnv), "http://127.0.0.1:") {
			t.Fatal("the agent is not configured with the machine service's address and its chat's key")
		}
		if status, body := callAI(t, client, envValue(env, c.baseEnv), c.callPath, fixtureMachineKey); status != http.StatusOK || body != "model reply" {
			t.Fatalf("model call through the route = %d %q", status, body)
		}
	}
	if f.reached() != 1 {
		t.Fatal("the call did not reach SAM exactly once")
	}
	if len(f.systemMessages()) != 0 {
		t.Fatal("a routed start posted a chat notice")
	}
}

func (f *machineFixture) assertRenewalUnavailable(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatalf("a Codex subscription did not start without its renewal route: %v", err)
	}
	if got := envValue(f.lastStartup(t).envVars, refreshEnv); got != codexRenewalUnavailableURL {
		t.Fatalf("Codex renews at %q, want the address that never resolves", got)
	}
	if strings.Contains(f.agentView(t), fixtureCallbackToken) {
		t.Fatal("the agent process holds the workspace credential")
	}
	notices := f.systemMessages()
	if len(notices) != 1 || !strings.Contains(notices[0], "renewal is unavailable on this machine right now") ||
		!strings.Contains(notices[0], "this chat's connection to SAM on this machine is not open") {
		t.Fatalf("chat notices = %q, want one saying renewal is unavailable and why", notices)
	}
	records := f.outcomes("renewal_unavailable")
	if len(records) != 1 || records[0].message != aiRouteRenewalUnavailableReport || records[0].context["reason"] != aiRouteMachineUnavailable {
		t.Fatalf("records = %+v, want one renewal_unavailable", records)
	}
}

// The operator's switch is not applied where the machine service carries the route: switching it
// off would hand the coding agent's account the workspace credential. Each start still uses the route
// (or, with the route down, fails or goes without renewal), and the ignored switch is recorded.
func TestMachineAIRoute_SwitchedOffIsNotApplied(t *testing.T) {
	for _, c := range machineCases()[:3] {
		for _, down := range []bool{false, true} {
			name := c.name + "/route up"
			if down {
				name = c.name + "/route down"
			}
			t.Run(name, func(t *testing.T) {
				f := newMachineFixture(t, c, down)
				f.host.config.SamTools.AIRoute = false
				err := f.startAgentAs(c.agentType, c.cred(f.api))
				if n := len(f.outcomes("direct")); n != 0 {
					t.Fatalf("%d starts were handed the workspace credential with the switch off", n)
				}
				if asked := f.machine.asked(); len(asked) != 1 || asked[0].Use != c.use {
					t.Fatalf("machine route requests = %+v, want one %q", asked, c.use)
				}
				ignored := f.outcomes("machine_route")
				if len(ignored) != 1 || ignored[0].message != aiRouteSwitchNotAppliedReport ||
					ignored[0].context["reason"] != aiRouteSwitchNotApplied || ignored[0].context["runtime"] != "standalone" {
					t.Fatalf("records = %+v, want one saying the switch was not applied", ignored)
				}
				switch {
				case c.refusal != "" && down:
					f.assertRefused(t, err, aiRouteMachineUnavailable, machineRouteAdvice)
				case c.renews && down:
					f.assertRenewalUnavailable(t, err)
				default:
					f.assertRouted(t, err, c)
				}
			})
		}
	}
}

// Control: a plain own key needs no route, so the switch changes nothing for it and nothing is recorded.
func TestMachineAIRoute_SwitchedOffLeavesAPlainOwnKeyAlone(t *testing.T) {
	c := machineCases()[3]
	f := newMachineFixture(t, c, false)
	f.host.config.SamTools.AIRoute = false
	err := f.startAgentAs(c.agentType, c.cred(f.api))
	f.assertPlainOwnKey(t, err, f.machine.asked())
}

// An AI address on another host is refused before the machine service is asked: the workspace
// credential must not go there.
func TestMachineAIRoute_RefusesAnAddressOffTheControlPlane(t *testing.T) {
	c := machineCases()[0]
	f := newMachineFixture(t, c, false)
	err := f.startAgentAs(c.agentType, c.cred("https://elsewhere.example.test"))
	f.assertRefused(t, err, aiRouteEndpointNotSAM, "base domain")
	if len(f.machine.asked()) != 0 {
		t.Fatal("the machine service was asked for a route to another host")
	}
}
