package samtools

import (
	"net/http"
	"net/url"
	"strings"
)

// AIStandInKey is what the coding agent is given as its AI key when it uses SAM's AI proxy through
// this listener. The CLIs refuse to start without some key; this one is a fixed, public string, the
// same for every chat, and SAM accepts it nowhere. It grants nothing here either: who may call is
// decided by the network namespace, exactly as for SAM tools.
const AIStandInKey = "sam-local-ai-route"

// aiPathPrefix starts every path of SAM's AI proxy.
const aiPathPrefix = "/ai/"

// aiRoutes is every call the listener forwards to SAM's AI proxy, by path. The credential it adds is
// the workspace's, not one for AI calls alone, so nothing is forwarded by prefix: a path the
// harnesses do not need is not reachable through here.
var aiRoutes = map[string]string{
	"/ai/anthropic/v1/messages":              http.MethodPost,
	"/ai/anthropic/v1/messages/count_tokens": http.MethodPost,
	"/ai/v1/responses":                       http.MethodPost,
	"/ai/v1/chat/completions":                http.MethodPost,
	"/ai/v1/models":                          http.MethodGet,
}

// AIBaseURL is the address a coding agent uses in place of base, the AI proxy address SAM returned
// with the chat's AI key (https://api.<domain>/ai/anthropic, https://api.<domain>/ai/v1).
func (p *Proxy) AIBaseURL(base string) (string, error) {
	u, err := parseEndpoint(base)
	if err != nil {
		return "", err
	}
	return strings.TrimSuffix(p.URL(), Path) + strings.TrimRight(u.Path, "/"), nil
}

// aiTarget resolves an AI call to SAM's address and credential, or to the refusal to answer with.
// Only calls below the base SAM returned for this chat are forwarded, so a chat on one provider's
// route cannot use the other's.
func aiTarget(r *http.Request, upstream Upstream) (forwardTarget, *refusal) {
	method, known := aiRoutes[r.URL.Path]
	if !known || method != r.Method {
		return forwardTarget{}, &refusal{status: http.StatusNotFound, message: "not found"}
	}
	// Codex chats in one workspace share config.toml, so a chat on its person's own key can be pointed
	// at this address for a moment. Its call must fail, not run on SAM's credential and SAM's bill.
	if presentsAnotherKey(r.Header) {
		return forwardTarget{}, &refusal{status: http.StatusUnauthorized, message: "this address is for a chat that uses SAM's AI proxy"}
	}
	var base, token string
	ok := false
	if upstream != nil {
		base, token, ok = upstream()
	}
	if !ok || token == "" {
		return forwardTarget{}, &refusal{status: http.StatusServiceUnavailable, message: "this chat does not use SAM's AI proxy"}
	}
	endpoint, err := parseEndpoint(base)
	if err != nil {
		return forwardTarget{}, &refusal{status: http.StatusServiceUnavailable, message: "this chat's AI proxy address is unusable", err: err}
	}
	if !strings.HasPrefix(r.URL.Path, strings.TrimRight(endpoint.Path, "/")+"/") {
		return forwardTarget{}, &refusal{status: http.StatusNotFound, message: "not found"}
	}
	return forwardTarget{
		url:   &url.URL{Scheme: endpoint.Scheme, Host: endpoint.Host, Path: r.URL.Path, RawQuery: r.URL.RawQuery},
		token: token,
	}, nil
}

// presentsAnotherKey reports whether a call carries an AI key other than AIStandInKey. Harnesses send
// their key as Authorization (Codex) or as an API-key header (Claude Code, Anthropic SDKs), so both are
// checked. When Authorization is the stand-in, it is what identifies the chat, and any other key header
// is dropped before forwarding (dropClientCredentials).
func presentsAnotherKey(h http.Header) bool {
	if auth := h.Get("Authorization"); auth != "" {
		return auth != "Bearer "+AIStandInKey
	}
	for _, name := range []string{"X-Api-Key", "Api-Key"} {
		for _, v := range h.Values(name) {
			if v != "" && v != AIStandInKey {
				return true
			}
		}
	}
	return false
}

// dropClientCredentials removes every credential a client could have put on a request, other than
// Authorization, which the listener always replaces with its own.
func dropClientCredentials(h http.Header) {
	for name := range h {
		switch lower := strings.ToLower(name); {
		case lower == "cookie", lower == "proxy-authorization", lower == "x-api-key", lower == "api-key",
			strings.HasPrefix(lower, "cf-aig-"): // Cloudflare AI Gateway's own credential and routing headers
			delete(h, name)
		}
	}
}
