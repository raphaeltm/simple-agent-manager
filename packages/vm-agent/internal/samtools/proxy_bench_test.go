package samtools

import (
	"bytes"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// The proxy's own cost per call, against a local TLS stand-in for SAM: a call straight to it (what
// an agent did before the proxy) and the same call through the proxy. The difference is the
// proxy's overhead; the real network to the control plane comes on top of both and dominates.
func BenchmarkSamToolsCall(b *testing.B) {
	small := []byte(`{"jsonrpc":"2.0","id":1,"method":"ping","params":{}}`)
	large := []byte(`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"x","arguments":{"blob":"` +
		strings.Repeat("x", 256<<10) + `"}}}`)
	listResponse := []byte(`{"jsonrpc":"2.0","id":1,"result":{"tools":[` +
		strings.TrimSuffix(strings.Repeat(`{"name":"tool","description":"`+strings.Repeat("d", 900)+`"},`, 100), ",") + `]}}`)

	sam := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		w.Header().Set("Content-Type", "application/json")
		if r.Header.Get("X-Bench-Large-Response") != "" {
			_, _ = w.Write(listResponse)
			return
		}
		_, _ = io.WriteString(w, `{"jsonrpc":"2.0","id":1,"result":{}}`)
	}))
	b.Cleanup(sam.Close)
	upstream := func() (string, string, bool) { return sam.URL + Path, "bench-token", true }
	proxy, err := Open(Config{Transport: sam.Client().Transport}, ContainerNamespace{}, upstream)
	if err != nil {
		b.Fatal(err)
	}
	b.Cleanup(func() { _ = proxy.Close() })

	direct := sam.Client()
	local := &http.Client{Transport: &http.Transport{MaxIdleConnsPerHost: 16}}
	for _, tc := range []struct {
		name          string
		body          []byte
		largeResponse bool
	}{
		{"small", small, false},
		{"large-request-256KiB", large, false},
		{"large-response-90KiB", small, true},
	} {
		for _, route := range []struct {
			name   string
			client *http.Client
			url    string
			auth   string
		}{
			{"direct", direct, sam.URL + Path, "Bearer bench-token"},
			{"proxied", local, proxy.URL(), ""},
		} {
			b.Run(tc.name+"/"+route.name, func(b *testing.B) {
				b.SetBytes(int64(len(tc.body)))
				b.ReportAllocs()
				for b.Loop() {
					req, _ := http.NewRequest(http.MethodPost, route.url, bytes.NewReader(tc.body))
					req.Header.Set("Content-Type", "application/json")
					if route.auth != "" {
						req.Header.Set("Authorization", route.auth)
					}
					if tc.largeResponse {
						req.Header.Set("X-Bench-Large-Response", "1")
					}
					res, err := route.client.Do(req)
					if err != nil {
						b.Fatal(err)
					}
					n, err := io.Copy(io.Discard, res.Body)
					res.Body.Close()
					if res.StatusCode != http.StatusOK || err != nil {
						b.Fatalf("status %d, body error %v", res.StatusCode, err)
					}
					if tc.largeResponse && n != int64(len(listResponse)) {
						b.Fatalf("response truncated: %d of %d bytes", n, len(listResponse))
					}
				}
			})
		}
	}
}

// The same comparison for AI calls: time to the first byte of a streamed answer, and a whole call
// with a large prompt or a long streamed answer.
func BenchmarkAICall(b *testing.B) {
	const events = 2000
	event := []byte("event: content_block_delta\ndata: {\"delta\":{\"text\":\"" + strings.Repeat("t", 40) + "\"}}\n\n")
	sam := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		w.Header().Set("Content-Type", "text/event-stream")
		n := 1
		if r.Header.Get("X-Bench-Long-Reply") != "" {
			n = events
		}
		for range n {
			_, _ = w.Write(event)
			_ = http.NewResponseController(w).Flush()
		}
	}))
	b.Cleanup(sam.Close)
	const path = "/ai/anthropic/v1/messages"
	proxy, err := Open(Config{
		Transport: sam.Client().Transport,
		AI:        func() (string, string, bool) { return sam.URL + "/ai/anthropic", "bench-token", true },
	}, ContainerNamespace{}, func() (string, string, bool) { return "", "", false })
	if err != nil {
		b.Fatal(err)
	}
	b.Cleanup(func() { _ = proxy.Close() })

	local := &http.Client{Transport: &http.Transport{MaxIdleConnsPerHost: 16}}
	for _, tc := range []struct {
		name string
		body []byte
		long bool
	}{
		{"first-byte-small-prompt", []byte(`{}`), false},
		{"first-byte-prompt-900KiB", bytes.Repeat([]byte("p"), 900<<10), false},
		{"first-byte-prompt-4MiB", bytes.Repeat([]byte("p"), 4<<20), false},
		{"reply-2000-events", []byte(`{}`), true},
	} {
		for _, route := range []struct {
			name, url string
			client    *http.Client
		}{
			{"direct", sam.URL + path, sam.Client()},
			{"proxied", strings.TrimSuffix(proxy.URL(), Path) + path, local},
		} {
			b.Run(tc.name+"/"+route.name, func(b *testing.B) {
				for b.Loop() {
					req, _ := http.NewRequest(http.MethodPost, route.url, bytes.NewReader(tc.body))
					want := len(event)
					if tc.long {
						req.Header.Set("X-Bench-Long-Reply", "1")
						want *= events
					}
					res, err := route.client.Do(req)
					if err != nil {
						b.Fatal(err)
					}
					n, err := io.Copy(io.Discard, res.Body)
					res.Body.Close()
					if err != nil || res.StatusCode != http.StatusOK || n != int64(want) {
						b.Fatalf("status %d, %d of %d bytes, %v", res.StatusCode, n, want, err)
					}
				}
			})
		}
	}
}
