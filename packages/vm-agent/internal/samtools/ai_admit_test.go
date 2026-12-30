package samtools

import (
	"errors"
	"net/http"
	"strings"
	"testing"
	"time"
)

const (
	testChatAIKey   = "fixture-chat-ai-key"
	testChatSegment = "fixture-chat-segment"
	testChatStandIn = "fixture-chat-tools-stand-in"
)

// openAdmittedProxy opens a listener whose SAM tools admit testChatStandIn and whose AI and renewal
// routes admit what AIAdmit admits: testChatAIKey on AI paths, testChatSegment on the renewal path.
func openAdmittedProxy(t *testing.T, cp *fakeControlPlane) *Proxy {
	t.Helper()
	cfg := Config{Transport: cp.Client().Transport, ReadHeaderTimeout: 5 * time.Second}
	cfg.AI = func() (string, string, bool) { return cp.URL + "/ai/v1", testAIToken, true }
	cfg.CodexRefresh = func() (string, string, bool) { return cp.URL + "/api/auth/codex-refresh", testAIToken, true }
	cfg.Admit = func(r *http.Request) error {
		if r.Header.Get("Authorization") != "Bearer "+testChatStandIn {
			return errors.New("not the chat's stand-in")
		}
		return nil
	}
	cfg.AIAdmit = func(r *http.Request) error {
		if segment, ok := strings.CutPrefix(r.URL.Path, CodexRefreshPath+"/"); ok {
			if segment != testChatSegment {
				return errors.New("wrong segment")
			}
			return nil
		}
		if r.URL.Path == CodexRefreshPath {
			return errors.New("no segment")
		}
		if r.Header.Get("Authorization") != "Bearer "+testChatAIKey && r.Header.Get("X-Api-Key") != testChatAIKey {
			return errors.New("not the chat's key")
		}
		return nil
	}
	proxy, err := Open(cfg, ContainerNamespace{}, func() (string, string, bool) { return cp.URL + Path, testToolsToken, true })
	if err != nil {
		t.Fatalf("open proxy: %v", err)
	}
	t.Cleanup(func() { _ = proxy.Close() })
	return proxy
}

// With AIAdmit, the AI and renewal routes admit the chat's own key and segment, and SAM tools keep
// admitting only their own stand-in: neither credential opens the other's route.
func TestAIAdmitDecidesForTheAIAndRenewalRoutesOnly(t *testing.T) {
	for _, tc := range []struct {
		name, path string
		headers    map[string]string
		want       int
	}{
		{"AI call with the chat's key as Bearer", "/ai/v1/responses", map[string]string{"Authorization": "Bearer " + testChatAIKey}, http.StatusOK},
		{"AI call with the chat's key as x-api-key", "/ai/v1/responses", map[string]string{"X-Api-Key": testChatAIKey}, http.StatusOK},
		{"AI call with the SAM tools stand-in", "/ai/v1/responses", map[string]string{"Authorization": "Bearer " + testChatStandIn}, http.StatusUnauthorized},
		{"AI call with the fixed stand-in", "/ai/v1/responses", map[string]string{"Authorization": "Bearer " + AIStandInKey}, http.StatusUnauthorized},
		{"AI call with no key", "/ai/v1/responses", map[string]string{}, http.StatusUnauthorized},
		{"SAM tools with the chat's AI key", Path, map[string]string{"Authorization": "Bearer " + testChatAIKey}, http.StatusUnauthorized},
		{"SAM tools with their stand-in", Path, map[string]string{"Authorization": "Bearer " + testChatStandIn}, http.StatusOK},
		{"renewal at the chat's segment", CodexRefreshPath + "/" + testChatSegment, nil, http.StatusOK},
		{"renewal at another segment", CodexRefreshPath + "/another", nil, http.StatusUnauthorized},
		{"renewal with no segment", CodexRefreshPath, nil, http.StatusUnauthorized},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cp := newFakeControlPlane(t, nil)
			proxy := openAdmittedProxy(t, cp)
			res, _ := do(t, "POST", localURL(proxy, tc.path), tc.headers, strings.NewReader(`{}`))
			if reached := len(cp.seen()) == 1; res.StatusCode != tc.want || reached != (tc.want == http.StatusOK) {
				t.Fatalf("status = %d, want %d; reached SAM: %v", res.StatusCode, tc.want, reached)
			}
		})
	}
}

// The chat's renewal segment stays on the listener: SAM gets its one renewal address with the
// listener's credential, and the agent's address is the plain address plus the segment.
func TestRenewalAtAChatSegmentReachesSAMsAddress(t *testing.T) {
	got := make(chan *http.Request, 1)
	cp := newFakeControlPlane(t, func(w http.ResponseWriter, r *http.Request) { got <- r })
	proxy := openAdmittedProxy(t, cp)
	if proxy.CodexRefreshURLAt(testChatSegment) != localURL(proxy, CodexRefreshPath+"/"+testChatSegment) {
		t.Fatal("the renewal address given to Codex does not end in the chat's segment")
	}
	res, _ := do(t, "POST", proxy.CodexRefreshURLAt(testChatSegment), nil, nil)
	if res.StatusCode != http.StatusOK {
		t.Fatalf("status = %d", res.StatusCode)
	}
	r := receive(t, got)
	if r.URL.Path != "/api/auth/codex-refresh" || r.URL.RawQuery != "token="+testAIToken {
		t.Fatal("SAM did not get exactly its renewal address with the listener's credential")
	}
}
