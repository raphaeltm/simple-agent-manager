package machine

import (
	"bytes"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/workspace/vm-agent/internal/samtools"
)

// The cost of a SAM tools call through a slot's listener on an own Linux machine, against a local
// TLS stand-in for SAM: straight to it (what a chat did before) and through the listener, which reads
// the chat's token from the slot record under the slot manager's lock on every request. "parallel"
// runs many chats of several slots at once, so the shared lock is contended. The real network to the
// control plane comes on top of both and dominates.
func BenchmarkSlotSamToolsCall(b *testing.B) {
	small := []byte(`{"jsonrpc":"2.0","id":1,"method":"ping","params":{}}`)
	large := []byte(`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"x","arguments":{"blob":"` +
		strings.Repeat("x", 256<<10) + `"}}}`)
	sam := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		if r.Header.Get("Authorization") == "" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"jsonrpc":"2.0","id":1,"result":{}}`)
	}))
	b.Cleanup(sam.Close)

	m := &slotManager{slots: map[string]*Slot{}, samTools: newSamToolsListeners("")}
	m.samTools.config.Transport = sam.Client().Transport
	var urls []string
	for slot := range 4 {
		workspaceID := fmt.Sprintf("WS%d", slot)
		chats := map[string]SlotSamTools{}
		for chat := range 4 {
			chats[fmt.Sprintf("S%d", chat)] = SlotSamTools{Endpoint: sam.URL + samtools.Path, Token: "bench-token", StandIn: standInPrefix + "x"}
		}
		m.slots[workspaceID] = &Slot{WorkspaceID: workspaceID, HandedOver: true, SamTools: chats}
		m.openSamTools(workspaceID, samtools.ContainerNamespace{ID: "ns-" + workspaceID}, chats)
		for _, proxy := range m.samTools.slots[workspaceID].proxies {
			urls = append(urls, proxy.URL())
		}
	}
	b.Cleanup(func() {
		for workspaceID := range m.slots {
			m.closeSamTools(workspaceID)
		}
	})
	if len(urls) != 16 {
		b.Fatalf("%d listeners open, want 16", len(urls))
	}

	direct := sam.Client()
	direct.Transport.(*http.Transport).MaxIdleConnsPerHost = 64
	local := &http.Client{Transport: &http.Transport{MaxIdleConnsPerHost: 64}}
	call := func(b *testing.B, client *http.Client, url, auth string, body []byte) {
		req, _ := http.NewRequest(http.MethodPost, url, bytes.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		if auth != "" {
			req.Header.Set("Authorization", auth)
		}
		res, err := client.Do(req)
		if err != nil {
			b.Fatal(err)
		}
		_, err = io.Copy(io.Discard, res.Body)
		res.Body.Close()
		if res.StatusCode != http.StatusOK || err != nil {
			b.Fatalf("status %d, body error %v", res.StatusCode, err)
		}
	}
	for _, tc := range []struct {
		name string
		body []byte
	}{{"small", small}, {"large-request-256KiB", large}} {
		routes := []struct {
			name   string
			client *http.Client
			url    func(int) string
			auth   string
		}{
			{"direct", direct, func(int) string { return sam.URL + samtools.Path }, "Bearer bench-token"},
			{"proxied", local, func(i int) string { return urls[i%len(urls)] }, ""},
		}
		for _, route := range routes {
			b.Run(tc.name+"/serial/"+route.name, func(b *testing.B) {
				b.SetBytes(int64(len(tc.body)))
				b.ReportAllocs()
				i := 0
				for b.Loop() {
					call(b, route.client, route.url(i), route.auth, tc.body)
					i++
				}
			})
			b.Run(tc.name+"/parallel/"+route.name, func(b *testing.B) {
				b.SetBytes(int64(len(tc.body)))
				b.ReportAllocs()
				b.SetParallelism(4) // 4 × GOMAXPROCS chats calling at once
				var next atomic.Int64
				b.RunParallel(func(pb *testing.PB) {
					i := int(next.Add(1))
					for pb.Next() {
						call(b, route.client, route.url(i), route.auth, tc.body)
						i++
					}
				})
			})
		}
	}
}
