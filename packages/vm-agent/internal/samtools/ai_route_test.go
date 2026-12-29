package samtools

import (
	"bufio"
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/config"
)

const (
	testAIToken    = "fixture-workspace-credential"
	testToolsToken = "fixture-sam-tools-token"
)

// openAIProxy opens a listener for a chat whose AI calls go to base on cp ("" for a chat that does
// not use SAM's AI proxy), next to its SAM tools.
func openAIProxy(t *testing.T, cp *httptest.Server, base string) *Proxy {
	t.Helper()
	cfg := Config{Transport: cp.Client().Transport, ReadHeaderTimeout: 5 * time.Second}
	cfg.AI = func() (string, string, bool) { return cp.URL + base, testAIToken, base != "" }
	proxy, err := Open(cfg, ContainerNamespace{}, func() (string, string, bool) { return cp.URL + Path, testToolsToken, true })
	if err != nil {
		t.Fatalf("open proxy: %v", err)
	}
	t.Cleanup(func() { _ = proxy.Close() })
	return proxy
}

func localURL(p *Proxy, path string) string { return strings.TrimSuffix(p.URL(), Path) + path }

func do(t *testing.T, method, url string, headers map[string]string, body io.Reader) (*http.Response, string) {
	t.Helper()
	req, err := http.NewRequest(method, url, body)
	if err != nil {
		t.Fatal(err)
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", method, url, err)
	}
	defer res.Body.Close()
	data, err := io.ReadAll(res.Body)
	if err != nil {
		t.Fatalf("read answer: %v", err)
	}
	return res, string(data)
}

func receive[T any](t *testing.T, ch <-chan T) T {
	t.Helper()
	select {
	case v := <-ch:
		return v
	case <-time.After(10 * time.Second):
		t.Fatal("the call never reached SAM")
		panic("unreachable")
	}
}

// The workspace credential opens far more than AI calls, so the listener forwards an exact list and
// nothing else. The paths below are real control plane routes that accept the same credential.
func TestAIRouteForwardsOnlyTheListedCalls(t *testing.T) {
	for _, tc := range []struct {
		base, method, path string
		want               int
	}{
		{"/ai/anthropic", "POST", "/ai/anthropic/v1/messages?beta=true", 200},
		{"/ai/anthropic", "POST", "/ai/anthropic/v1/messages/count_tokens", 200},
		{"/ai/v1", "POST", "/ai/v1/responses", 200},
		{"/ai/v1", "POST", "/ai/v1/chat/completions", 200},
		{"/ai/v1", "GET", "/ai/v1/models", 200},

		{"/ai/anthropic", "GET", "/ai/anthropic/v1/messages", 404},
		{"/ai/anthropic", "POST", "/ai/anthropic/v1/messages/", 404},
		{"/ai/anthropic", "POST", "/ai/anthropic/v1/messages/../../../api/workspaces/w/agent-key", 404},
		{"/ai/anthropic", "POST", "/ai/anthropic/v1/messages/%2e%2e/%2e%2e/%2e%2e/%2e%2e/api/workspaces/w/agent-key", 404},
		{"/ai/anthropic", "POST", "//ai/anthropic/v1/messages", 404},
		{"/ai/anthropic", "POST", "/ai/proxy/x/anthropic/v1/messages", 404},
		{"/ai/anthropic", "POST", "/ai/v1/responses", 404}, // the other provider's route
		{"/ai/v1", "POST", "/ai/anthropic/v1/messages", 404},
		{"/ai/v1", "POST", "/api/workspaces/w/agent-key", 404},
		{"/ai/v1", "GET", "/api/workspaces/w/runtime-assets", 404},
		{"/ai/v1", "POST", "/api/workspaces/w/git-token", 404},
		{"/ai/v1", "GET", "/", 404},
		{"", "POST", "/ai/v1/responses", 503}, // a chat that does not use SAM's AI proxy
	} {
		t.Run(tc.base+" "+tc.method+" "+tc.path, func(t *testing.T) {
			cp := newFakeControlPlane(t, nil)
			proxy := openAIProxy(t, cp.Server, tc.base)
			res, _ := do(t, tc.method, localURL(proxy, tc.path), nil, nil)
			if res.StatusCode != tc.want {
				t.Fatalf("status = %d, want %d", res.StatusCode, tc.want)
			}
			seen := cp.seen()
			if tc.want != 200 {
				if len(seen) != 0 {
					t.Fatalf("refused call still reached SAM at %q", seen[0].path)
				}
				return
			}
			path, query, _ := strings.Cut(tc.path, "?")
			if len(seen) != 1 || seen[0].path != path || seen[0].query != query || seen[0].method != tc.method {
				t.Fatalf("SAM saw %d calls, want one %s %s", len(seen), tc.method, tc.path)
			}
			if seen[0].auth != "Bearer "+testAIToken {
				t.Fatal("the call did not carry the workspace credential")
			}
		})
	}
}

// Each route adds its own credential: the AI one never travels to SAM tools, nor the other way round.
func TestSamToolsAndAIRouteKeepTheirCredentialsApart(t *testing.T) {
	cp := newFakeControlPlane(t, nil)
	proxy := openAIProxy(t, cp.Server, "/ai/v1")
	do(t, "POST", proxy.URL(), nil, nil)
	do(t, "POST", localURL(proxy, "/ai/v1/responses"), nil, nil)
	seen := cp.seen()
	if len(seen) != 2 || seen[0].auth != "Bearer "+testToolsToken || seen[1].auth != "Bearer "+testAIToken {
		t.Fatal("a route forwarded a call with the other route's credential")
	}
}

// Whatever a client puts on a request as a credential stays here: SAM sees one Authorization, the
// listener's own.
func TestAIRouteReplacesEveryClientCredential(t *testing.T) {
	got := make(chan http.Header, 1)
	cp := newFakeControlPlane(t, func(w http.ResponseWriter, r *http.Request) { got <- r.Header.Clone() })
	proxy := openAIProxy(t, cp.Server, "/ai/anthropic")
	client := map[string]string{
		"Authorization": "Bearer " + AIStandInKey, "X-Api-Key": "client-value", "Api-Key": "client-value",
		"Cookie": "a=client-value", "Proxy-Authorization": "client-value",
		"Cf-Aig-Authorization": "client-value", "Cf-Aig-Metadata": "client-value",
		"Anthropic-Version": "2023-06-01", "Anthropic-Beta": "control",
	}
	do(t, "POST", localURL(proxy, "/ai/anthropic/v1/messages"), client, nil)
	h := receive(t, got)
	if values := h.Values("Authorization"); len(values) != 1 || values[0] != "Bearer "+testAIToken {
		t.Fatal("Authorization is not exactly the listener's own")
	}
	for name, values := range h {
		for _, v := range values {
			if strings.Contains(v, "client-value") || strings.Contains(v, AIStandInKey) {
				t.Errorf("client credential header %s reached SAM", name)
			}
		}
	}
	if h.Get("Anthropic-Version") == "" || h.Get("Anthropic-Beta") != "control" {
		t.Error("control: the harness's own protocol headers must pass through")
	}
}

// A chat on its person's own AI key that reaches another chat's address gets a refusal: the call must
// not run on the workspace's credential.
func TestAIRouteRefusesACallWithAnotherKey(t *testing.T) {
	for name, tc := range map[string]struct {
		headers map[string]string
		want    int
	}{
		"a person's own key":              {map[string]string{"Authorization": "Bearer own-key-fixture"}, http.StatusUnauthorized},
		"a person's own key as X-Api-Key": {map[string]string{"X-Api-Key": "own-key-fixture"}, http.StatusUnauthorized},
		"a person's own key as Api-Key":   {map[string]string{"Api-Key": "own-key-fixture"}, http.StatusUnauthorized},
		"control: stand-in":               {map[string]string{"Authorization": "Bearer " + AIStandInKey}, http.StatusOK},
		"control: stand-in as X-Api-Key":  {map[string]string{"X-Api-Key": AIStandInKey}, http.StatusOK},
		"control: stand-in as Api-Key":    {map[string]string{"Api-Key": AIStandInKey}, http.StatusOK},
		"control: no key header at all":   {map[string]string{}, http.StatusOK},
	} {
		t.Run(name, func(t *testing.T) {
			cp := newFakeControlPlane(t, nil)
			proxy := openAIProxy(t, cp.Server, "/ai/v1")
			res, _ := do(t, "POST", localURL(proxy, "/ai/v1/responses"), tc.headers, nil)
			if reached := len(cp.seen()) == 1; res.StatusCode != tc.want || reached != (tc.want == http.StatusOK) {
				t.Fatalf("status = %d, want %d; reached SAM: %v", res.StatusCode, tc.want, reached)
			}
		})
	}
}

func TestAIRouteRefusesBrowsersAndRelays(t *testing.T) {
	for name, headers := range map[string]map[string]string{
		"browser": {"Origin": "https://evil.example"},
		"relay":   {"X-Forwarded-For": "10.0.0.1"},
	} {
		t.Run(name, func(t *testing.T) {
			cp := newFakeControlPlane(t, nil)
			proxy := openAIProxy(t, cp.Server, "/ai/v1")
			res, _ := do(t, "POST", localURL(proxy, "/ai/v1/responses"), headers, nil)
			if res.StatusCode != http.StatusForbidden || len(cp.seen()) != 0 {
				t.Fatalf("status %d, %d calls reached SAM", res.StatusCode, len(cp.seen()))
			}
		})
	}
}

func TestAIRouteRefusesAnUnusableBase(t *testing.T) {
	cp := newFakeControlPlane(t, nil)
	for name, up := range map[string]Upstream{
		"plain http":  func() (string, string, bool) { return "http://api.example.test/ai/v1", testAIToken, true },
		"empty token": func() (string, string, bool) { return cp.URL + "/ai/v1", "", true },
		"nil":         nil,
	} {
		t.Run(name, func(t *testing.T) {
			proxy, err := Open(Config{Transport: cp.Client().Transport, AI: up}, ContainerNamespace{},
				func() (string, string, bool) { return "", "", false })
			if err != nil {
				t.Fatal(err)
			}
			defer proxy.Close()
			res, _ := do(t, "POST", localURL(proxy, "/ai/v1/responses"), nil, nil)
			if res.StatusCode != http.StatusServiceUnavailable || len(cp.seen()) != 0 {
				t.Fatalf("status %d, %d calls reached SAM", res.StatusCode, len(cp.seen()))
			}
		})
	}
}

func TestAIBaseURLKeepsThePathOnTheLocalAddress(t *testing.T) {
	cp := newFakeControlPlane(t, nil)
	proxy := openAIProxy(t, cp.Server, "/ai/v1")
	for base, want := range map[string]string{
		"https://api.example.test/ai/anthropic": localURL(proxy, "/ai/anthropic"),
		"https://api.example.test/ai/v1/":       localURL(proxy, "/ai/v1"),
	} {
		if got, err := proxy.AIBaseURL(base); err != nil || got != want {
			t.Errorf("AIBaseURL(%q) = %q, %v, want %q", base, got, err, want)
		}
	}
	if _, err := proxy.AIBaseURL("http://api.example.test/ai/v1"); err == nil {
		t.Error("a plain http base was accepted")
	}
}

// A prompt of several MB and an answer of several MB arrive whole.
func TestAIRouteCarriesLargePromptsAndLongReplies(t *testing.T) {
	const promptSize, replySize = 6 << 20, 8 << 20
	received := make(chan int64, 1)
	sam := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n, _ := io.Copy(io.Discard, r.Body)
		received <- n
		w.Header().Set("Content-Type", "text/event-stream")
		chunk := []byte("data: " + strings.Repeat("x", 1016) + "\n\n")
		for sent := 0; sent < replySize; sent += len(chunk) {
			_, _ = w.Write(chunk)
		}
	}))
	t.Cleanup(sam.Close)
	proxy := openAIProxy(t, sam, "/ai/anthropic")
	res, body := do(t, "POST", localURL(proxy, "/ai/anthropic/v1/messages"), nil, strings.NewReader(strings.Repeat("p", promptSize)))
	if n := receive(t, received); n != promptSize || res.StatusCode != http.StatusOK || len(body) != replySize {
		t.Fatalf("SAM received %d of %d bytes; status %d; the agent received %d of %d", n, promptSize, res.StatusCode, len(body), replySize)
	}
}

// Tokens of a streamed answer reach the agent one by one, and interrupting the agent ends the
// model call at SAM (which is what stops the spend).
func TestAIRouteStreamsAndCancels(t *testing.T) {
	ended := make(chan struct{})
	sam := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(w, "data: first token\n\n")
		w.(http.Flusher).Flush()
		<-r.Context().Done() // a model that keeps generating until the call is cancelled
		close(ended)
	}))
	t.Cleanup(sam.Close)
	proxy := openAIProxy(t, sam, "/ai/v1")

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	watchdog := time.AfterFunc(10*time.Second, cancel) // a buffering proxy must fail here, not hang
	defer watchdog.Stop()
	req, _ := http.NewRequestWithContext(ctx, "POST", localURL(proxy, "/ai/v1/responses"), strings.NewReader("{}"))
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("no answer while the model was still generating: %v", err)
	}
	defer res.Body.Close()
	if line, err := bufio.NewReader(res.Body).ReadString('\n'); err != nil || line != "data: first token\n" {
		t.Fatalf("first token = %q, %v", line, err)
	}
	select {
	case <-ended:
		t.Fatal("control: the call must still be running before it is cancelled")
	default:
	}
	cancel()
	select {
	case <-ended:
	case <-time.After(5 * time.Second):
		t.Fatal("the model call went on after the agent cancelled it")
	}
}

// SAM refuses an oversized prompt while it is still arriving. The agent must see that answer (it
// shortens the conversation and tries again), not a failed connection. Through the transport and
// protocol production uses.
func TestAIRoutePassesARefusalOfAnUnfinishedUpload(t *testing.T) {
	sam := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.ProtoMajor != 2 {
			t.Errorf("control: SAM was called over %s, want HTTP/2", r.Proto)
		}
		_, _ = io.CopyN(io.Discard, r.Body, 64<<10)
		w.WriteHeader(http.StatusRequestEntityTooLarge)
		_, _ = io.WriteString(w, "too large")
	}))
	sam.EnableHTTP2 = true
	sam.StartTLS()
	t.Cleanup(sam.Close)
	transport := config.NewSamToolsProxyTransport(0, 0)
	transport.TLSClientConfig = sam.Client().Transport.(*http.Transport).TLSClientConfig.Clone()
	proxy, err := Open(Config{Transport: transport, AI: func() (string, string, bool) { return sam.URL + "/ai/v1", testAIToken, true }},
		ContainerNamespace{}, func() (string, string, bool) { return "", "", false })
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = proxy.Close() })
	for range 20 {
		res, body := do(t, "POST", localURL(proxy, "/ai/v1/responses"), nil, strings.NewReader(strings.Repeat("p", 6<<20)))
		if res.StatusCode != http.StatusRequestEntityTooLarge || body != "too large" {
			t.Fatalf("status %d %q, want SAM's 413", res.StatusCode, body)
		}
	}
}

// A switched protocol would be a raw connection to SAM, opened with the credential and out of reach
// of the list of calls.
func TestProxyNeverAsksForAnUpgrade(t *testing.T) {
	got := make(chan http.Header, 1)
	cp := newFakeControlPlane(t, func(w http.ResponseWriter, r *http.Request) { got <- r.Header.Clone() })
	proxy := openAIProxy(t, cp.Server, "/ai/v1")
	for _, path := range []string{"/ai/v1/responses", Path} {
		do(t, "POST", localURL(proxy, path), map[string]string{"Connection": "Upgrade", "Upgrade": "websocket", "X-Control": "kept"}, nil)
		h := receive(t, got)
		if h.Get("Upgrade") != "" || h.Get("Connection") != "" {
			t.Errorf("%s: SAM was asked for an upgrade", path)
		}
		if h.Get("X-Control") != "kept" {
			t.Errorf("%s: control header was lost", path)
		}
	}
}
