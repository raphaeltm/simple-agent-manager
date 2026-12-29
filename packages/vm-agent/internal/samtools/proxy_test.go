package samtools

import (
	"bufio"
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// fakeControlPlane is an HTTPS server standing in for https://api.<domain>/mcp.
type fakeControlPlane struct {
	*httptest.Server
	mu       sync.Mutex
	requests []seenRequest
}

type seenRequest struct {
	method, path, query, auth, cookie, body string
}

func newFakeControlPlane(t *testing.T, handler func(w http.ResponseWriter, r *http.Request)) *fakeControlPlane {
	t.Helper()
	cp := &fakeControlPlane{}
	cp.Server = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		cp.mu.Lock()
		cp.requests = append(cp.requests, seenRequest{r.Method, r.URL.Path, r.URL.RawQuery, r.Header.Get("Authorization"), r.Header.Get("Cookie"), string(body)})
		cp.mu.Unlock()
		if handler != nil {
			handler(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"jsonrpc":"2.0","id":1,"result":{"ok":true}}`)
	}))
	t.Cleanup(cp.Close)
	return cp
}

func (cp *fakeControlPlane) seen() []seenRequest {
	cp.mu.Lock()
	defer cp.mu.Unlock()
	return append([]seenRequest(nil), cp.requests...)
}

type tokenBox struct{ v atomic.Pointer[string] }

func (b *tokenBox) set(token string) { b.v.Store(&token) }

func openTestProxy(t *testing.T, cp *fakeControlPlane, tokens *tokenBox) *Proxy {
	t.Helper()
	endpoint := cp.URL + "/mcp"
	proxy, err := Open(Config{Transport: cp.Client().Transport, ReadHeaderTimeout: 5 * time.Second}, ContainerNamespace{}, func() (string, string, bool) {
		token := tokens.v.Load()
		if token == nil {
			return "", "", false
		}
		return endpoint, *token, true
	})
	if err != nil {
		t.Fatalf("open proxy: %v", err)
	}
	t.Cleanup(func() { _ = proxy.Close() })
	return proxy
}

func post(t *testing.T, url string, mutate func(*http.Request)) (*http.Response, string) {
	t.Helper()
	req, err := http.NewRequest(http.MethodPost, url, strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"tools/list"}`))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	if mutate != nil {
		mutate(req)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("request: %v", err)
	}
	defer res.Body.Close()
	body, _ := io.ReadAll(res.Body)
	return res, string(body)
}

func TestProxyAddsTheChatTokenAndPassesTheCallThrough(t *testing.T) {
	cp := newFakeControlPlane(t, nil)
	tokens := &tokenBox{}
	tokens.set("fixture-token-a")
	proxy := openTestProxy(t, cp, tokens)

	res, body := post(t, proxy.URL(), func(r *http.Request) {
		// Whatever the client sends as credentials must not reach SAM.
		r.Header.Set("Authorization", "Bearer client-supplied")
		r.Header.Set("Cookie", "session=client")
		r.Header.Set("Mcp-Session-Id", "abc")
	})

	if res.StatusCode != http.StatusOK || !strings.Contains(body, `"ok":true`) {
		t.Fatalf("status = %d body = %q, want the control plane's answer", res.StatusCode, body)
	}
	seen := cp.seen()
	if len(seen) != 1 {
		t.Fatalf("control plane saw %d requests, want 1", len(seen))
	}
	got := seen[0]
	if got.method != http.MethodPost || got.path != "/mcp" || !strings.Contains(got.body, "tools/list") {
		t.Fatalf("forwarded %s %s body %q", got.method, got.path, got.body)
	}
	if got.auth != "Bearer fixture-token-a" {
		t.Fatal("forwarded request does not carry the chat's token")
	}
	if got.cookie != "" {
		t.Fatal("client cookie reached the control plane")
	}
}

// A renewal installs a new token through the session's MCP list; the next request must use it
// with no restart of anything.
func TestProxyUsesARenewedTokenFromTheNextRequest(t *testing.T) {
	cp := newFakeControlPlane(t, nil)
	tokens := &tokenBox{}
	tokens.set("fixture-token-a")
	proxy := openTestProxy(t, cp, tokens)

	post(t, proxy.URL(), nil)
	tokens.set("fixture-token-b")
	post(t, proxy.URL(), nil)

	seen := cp.seen()
	if len(seen) != 2 || seen[0].auth != "Bearer fixture-token-a" || seen[1].auth != "Bearer fixture-token-b" {
		t.Fatal("second request did not carry the renewed token")
	}
}

func TestProxyForwardsWebhookClaimPathAndQuery(t *testing.T) {
	cp := newFakeControlPlane(t, nil)
	tokens := &tokenBox{}
	tokens.set("fixture-token-a")
	proxy := openTestProxy(t, cp, tokens)

	res, _ := post(t, proxy.URL()+"/webhook-claims/claim-1?x=1", nil)

	seen := cp.seen()
	if res.StatusCode != http.StatusOK || len(seen) != 1 || seen[0].path != "/mcp/webhook-claims/claim-1" || seen[0].query != "x=1" {
		t.Fatalf("status %d, seen %+v", res.StatusCode, seen)
	}
}

func TestProxyRefusesWhatAnMcpClientNeverSends(t *testing.T) {
	cp := newFakeControlPlane(t, nil)
	tokens := &tokenBox{}
	tokens.set("fixture-token-a")
	proxy := openTestProxy(t, cp, tokens)
	base := strings.TrimSuffix(proxy.URL(), Path)

	cases := []struct {
		name   string
		url    string
		mutate func(*http.Request)
		want   int
	}{
		{"browser origin", proxy.URL(), func(r *http.Request) { r.Header.Set("Origin", "https://evil.example") }, http.StatusForbidden},
		{"foreign host (DNS rebinding)", proxy.URL(), func(r *http.Request) { r.Host = "evil.example" }, http.StatusForbidden},
		{"relayed by the local forward", proxy.URL(), func(r *http.Request) {
			r.Header.Set("X-Forwarded-Host", r.Host)
			r.Header.Set("X-Forwarded-For", "127.0.0.1")
		}, http.StatusForbidden},
		{"relayed (forwarded-for only)", proxy.URL(), func(r *http.Request) { r.Header.Set("X-Forwarded-For", "10.0.0.1") }, http.StatusForbidden},
		{"relayed (Forwarded)", proxy.URL(), func(r *http.Request) { r.Header.Set("Forwarded", "for=10.0.0.1") }, http.StatusForbidden},
		{"path outside /mcp", base + "/api/workspaces/x/agent-key", nil, http.StatusNotFound},
		{"prefix lookalike", base + "/mcpx", nil, http.StatusNotFound},
		{"dot segment", base + "/mcp/../api/x", nil, http.StatusNotFound},
		{"encoded segment", base + "/mcp/%2e%2e/api", nil, http.StatusNotFound},
		{"empty segment", base + "/mcp//x", nil, http.StatusNotFound},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			res, _ := post(t, tc.url, tc.mutate)
			if res.StatusCode != tc.want {
				t.Fatalf("status = %d, want %d", res.StatusCode, tc.want)
			}
		})
	}
	if n := len(cp.seen()); n != 0 {
		t.Fatalf("refused requests reached the control plane %d times", n)
	}
	// Liveness control: the same proxy still forwards an ordinary call.
	if res, _ := post(t, proxy.URL(), nil); res.StatusCode != http.StatusOK {
		t.Fatalf("control call status = %d, want 200", res.StatusCode)
	}
}

func TestProxyAnswers503WhenTheChatHasNoToken(t *testing.T) {
	cp := newFakeControlPlane(t, nil)
	proxy := openTestProxy(t, cp, &tokenBox{})

	res, _ := post(t, proxy.URL(), nil)

	if res.StatusCode != http.StatusServiceUnavailable || len(cp.seen()) != 0 {
		t.Fatalf("status = %d, forwarded %d", res.StatusCode, len(cp.seen()))
	}
}

func TestProxyAnswers503WhenTheChatsTokenIsEmpty(t *testing.T) {
	cp := newFakeControlPlane(t, nil)
	tokens := &tokenBox{}
	tokens.set("")
	proxy := openTestProxy(t, cp, tokens)

	res, _ := post(t, proxy.URL(), nil)

	if res.StatusCode != http.StatusServiceUnavailable || len(cp.seen()) != 0 {
		t.Fatalf("status = %d, forwarded %d", res.StatusCode, len(cp.seen()))
	}
}

func TestProxyRefusesANonHTTPSEndpoint(t *testing.T) {
	cp := newFakeControlPlane(t, nil)
	proxy, err := Open(Config{Transport: cp.Client().Transport}, ContainerNamespace{}, func() (string, string, bool) {
		return strings.Replace(cp.URL, "https://", "http://", 1) + "/mcp", "fixture-token-a", true
	})
	if err != nil {
		t.Fatal(err)
	}
	defer proxy.Close()

	res, _ := post(t, proxy.URL(), nil)

	if res.StatusCode != http.StatusServiceUnavailable || len(cp.seen()) != 0 {
		t.Fatalf("status = %d, forwarded %d", res.StatusCode, len(cp.seen()))
	}
}

// A streamed (SSE) answer must reach the agent as each event is written, not when the call ends.
func TestProxyStreamsServerSentEventsAsTheyArrive(t *testing.T) {
	release := make(chan struct{})
	var releaseOnce sync.Once
	releaseNow := func() { releaseOnce.Do(func() { close(release) }) }
	defer releaseNow() // a failed assertion must not leave the handler blocked
	cp := newFakeControlPlane(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(w, "data: first\n\n")
		w.(http.Flusher).Flush()
		<-release
		_, _ = io.WriteString(w, "data: second\n\n")
	})
	tokens := &tokenBox{}
	tokens.set("fixture-token-a")
	proxy := openTestProxy(t, cp, tokens)

	req, _ := http.NewRequest(http.MethodPost, proxy.URL(), strings.NewReader(`{}`))
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	reader := bufio.NewReader(res.Body)
	first := make(chan string, 1)
	go func() {
		line, _ := reader.ReadString('\n')
		first <- line
	}()
	select {
	case line := <-first:
		if line != "data: first\n" {
			t.Fatalf("first line = %q", line)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("first event did not arrive before the call finished: the proxy buffers")
	}
	releaseNow()
	rest, _ := io.ReadAll(reader)
	if !strings.Contains(string(rest), "data: second") {
		t.Fatalf("rest = %q", rest)
	}
}

// When the agent cancels a call, the forwarded request must end too.
func TestProxyCancelsTheForwardedCallWhenTheAgentGoesAway(t *testing.T) {
	upstreamDone := make(chan error, 1)
	started := make(chan struct{})
	cp := newFakeControlPlane(t, func(w http.ResponseWriter, r *http.Request) {
		close(started)
		select {
		case <-r.Context().Done():
			upstreamDone <- r.Context().Err()
		case <-time.After(10 * time.Second):
			upstreamDone <- nil
		}
	})
	tokens := &tokenBox{}
	tokens.set("fixture-token-a")
	proxy := openTestProxy(t, cp, tokens)

	ctx, cancel := context.WithCancel(context.Background())
	req, _ := http.NewRequestWithContext(ctx, http.MethodPost, proxy.URL(), strings.NewReader(`{}`))
	go func() {
		<-started
		cancel()
	}()
	_, _ = http.DefaultClient.Do(req)

	select {
	case err := <-upstreamDone:
		if err == nil {
			t.Fatal("forwarded call ran to its end after the agent cancelled")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("forwarded call was not cancelled")
	}
}

func TestProxyCloseStopsTheListener(t *testing.T) {
	cp := newFakeControlPlane(t, nil)
	tokens := &tokenBox{}
	tokens.set("fixture-token-a")
	proxy := openTestProxy(t, cp, tokens)
	url := proxy.URL()

	if err := proxy.Close(); err != nil {
		t.Fatal(err)
	}
	req, _ := http.NewRequest(http.MethodPost, url, strings.NewReader(`{}`))
	if res, err := http.DefaultClient.Do(req); err == nil {
		res.Body.Close()
		t.Fatal("closed proxy still answers")
	}
}

func TestUsableEndpoint(t *testing.T) {
	for endpoint, want := range map[string]bool{
		"https://api.example.test/mcp":         true,
		"http://api.example.test/mcp":          false,
		"https://user:pw@api.example.test/mcp": false,
		"https:///mcp":                         false,
		"::not a url":                          false,
		"":                                     false,
	} {
		if got := UsableEndpoint(endpoint); got != want {
			t.Errorf("UsableEndpoint(%q) = %v, want %v", endpoint, got, want)
		}
	}
}

// SAM can start answering before the proxy has finished sending it the request. Without full
// duplex the proxy's server closes the unread request body as soon as the answer's headers go
// out: the agent never sees the answer while its request is still in flight, and a large answer
// was cut off part-way when the upstream connection dropped.
func TestProxyKeepsSendingTheRequestWhileTheAnswerStarts(t *testing.T) {
	const half = 32 << 10
	const answerSize = 90 << 10
	answerStarted := make(chan struct{})
	gotBody := make(chan int64, 1)
	sam := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = http.NewResponseController(w).EnableFullDuplex()
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, "[")
		_ = http.NewResponseController(w).Flush()
		close(answerStarted)
		n, _ := io.Copy(io.Discard, r.Body)
		gotBody <- n
		_, _ = io.WriteString(w, strings.Repeat("d", answerSize))
	}))
	t.Cleanup(sam.Close)
	proxy, err := Open(Config{Transport: sam.Client().Transport}, ContainerNamespace{}, func() (string, string, bool) {
		return sam.URL + Path, "fixture-token-a", true
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = proxy.Close() })

	body, bodyWriter := io.Pipe()
	defer bodyWriter.Close()
	req, _ := http.NewRequest(http.MethodPost, proxy.URL(), body)
	req.ContentLength = 2 * half
	answers := make(chan *http.Response, 1)
	failures := make(chan error, 1)
	go func() {
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			failures <- err
			return
		}
		answers <- res
	}()
	if _, err := bodyWriter.Write(make([]byte, half)); err != nil {
		t.Fatal(err)
	}
	select {
	case <-answerStarted:
	case <-time.After(5 * time.Second):
		t.Fatal("SAM never received the start of the request")
	}
	var res *http.Response
	select {
	case res = <-answers:
	case err := <-failures:
		t.Fatalf("request: %v", err)
	case <-time.After(5 * time.Second):
		t.Fatal("the answer did not reach the agent while its request was still being sent")
	}
	defer res.Body.Close()
	if _, err := bodyWriter.Write(make([]byte, half)); err != nil {
		t.Fatal(err)
	}
	_ = bodyWriter.Close()
	answer, err := io.ReadAll(res.Body)
	if err != nil {
		t.Fatalf("answer cut off after %d bytes: %v", len(answer), err)
	}
	if len(answer) != answerSize+1 {
		t.Fatalf("answer is %d bytes, want %d", len(answer), answerSize+1)
	}
	if n := <-gotBody; n != 2*half {
		t.Fatalf("SAM received %d request bytes, want %d", n, 2*half)
	}
}

// A listener whose address was handed to agents reopens at the same port after its namespace's
// owner restarted (the machine service after a slot restart), and serves with the token of then.
func TestOpenAtReopensAtTheRecordedPort(t *testing.T) {
	cp := newFakeControlPlane(t, nil)
	tokens := &tokenBox{}
	tokens.set("fixture-token-a")
	first := openTestProxy(t, cp, tokens)
	port, url := first.Port(), first.URL()
	if err := first.Close(); err != nil {
		t.Fatal(err)
	}

	tokens.set("fixture-token-b")
	endpoint := cp.URL + "/mcp"
	again, err := OpenAt(Config{Transport: cp.Client().Transport, ReadHeaderTimeout: 5 * time.Second}, ContainerNamespace{}, port,
		func() (string, string, bool) { return endpoint, *tokens.v.Load(), true })
	if err != nil {
		t.Fatalf("reopen at port %d: %v", port, err)
	}
	t.Cleanup(func() { _ = again.Close() })
	if again.Port() != port || again.URL() != url {
		t.Fatalf("reopened at %s, want %s", again.URL(), url)
	}
	res, _ := post(t, url, nil)
	res.Body.Close()
	seen := cp.seen()
	if len(seen) != 1 || seen[0].auth != "Bearer fixture-token-b" {
		t.Fatalf("upstream saw %+v, want one call with the current token", seen)
	}
}

func TestOpenAtRefusesAPortOutOfRange(t *testing.T) {
	cp := newFakeControlPlane(t, nil)
	for _, port := range []int{-1, 65536} {
		if _, err := OpenAt(Config{Transport: cp.Client().Transport}, ContainerNamespace{}, port,
			func() (string, string, bool) { return "", "", false }); err == nil {
			t.Errorf("port %d accepted", port)
		}
	}
}

// Where the listener's address is one other accounts can reach, its owner sets Admit: a refused
// caller gets 401 and nothing reaches SAM; an admitted one is forwarded with the chat's token.
func TestProxyForwardsOnlyWhatAdmitAccepts(t *testing.T) {
	cp := newFakeControlPlane(t, nil)
	endpoint := cp.URL + "/mcp"
	var asked []string
	proxy, err := Open(Config{
		Transport:         cp.Client().Transport,
		ReadHeaderTimeout: 5 * time.Second,
		Admit: func(r *http.Request) error {
			asked = append(asked, r.Header.Get("Authorization"))
			if r.Header.Get("Authorization") != "Bearer the-chats-stand-in" {
				return errors.New("not this chat's")
			}
			return nil
		},
	}, ContainerNamespace{}, func() (string, string, bool) { return endpoint, "fixture-token-a", true })
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = proxy.Close() })

	for _, presented := range []string{"", "Bearer another-chats-stand-in"} {
		res, body := post(t, proxy.URL(), func(r *http.Request) {
			if presented != "" {
				r.Header.Set("Authorization", presented)
			}
		})
		if res.StatusCode != http.StatusUnauthorized || strings.Contains(body, "fixture-token-a") {
			t.Fatalf("%q: status %d body %q, want 401", presented, res.StatusCode, body)
		}
	}
	if len(cp.seen()) != 0 {
		t.Fatal("a refused call reached SAM")
	}
	res, _ := post(t, proxy.URL(), func(r *http.Request) { r.Header.Set("Authorization", "Bearer the-chats-stand-in") })
	if seen := cp.seen(); res.StatusCode != http.StatusOK || len(seen) != 1 || seen[0].auth != "Bearer fixture-token-a" {
		t.Fatalf("admitted call: status %d, SAM saw %+v", res.StatusCode, seen)
	}
	if len(asked) != 3 {
		t.Fatalf("Admit was asked %d times, want 3", len(asked))
	}
}
