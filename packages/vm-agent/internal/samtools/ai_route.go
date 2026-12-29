package samtools

import (
	"io"
	"mime"
	"net/http"
	"net/url"
	"strings"
)

// AIStandInKey is what the coding agent is given as its AI key when it uses SAM's AI proxy through
// this listener. The CLIs refuse to start without some key; this one is a fixed, public string, the
// same for every chat, and SAM accepts it nowhere. It grants nothing here either: who may call is
// decided by the network namespace, exactly as for SAM tools.
const AIStandInKey = "sam-local-ai-route"

// OwnKeyStandInKey is the key of a chat on its person's own key at a custom address. It differs from
// AIStandInKey so that such a chat, pointed at another chat's SAM AI proxy route through Codex's shared
// config.toml, is refused there rather than run on SAM's bill (aiTarget).
const OwnKeyStandInKey = "sam-local-own-key-route"

// aiPathPrefix starts every path of SAM's AI proxy.
const aiPathPrefix = "/ai/"

// SAM's address for a chat on its person's own key at a custom endpoint carries the workspace
// credential in its path (https://api.<domain>/ai/proxy/{wstoken}/anthropic); SAM adds the person's
// key on its side. The agent's address has localPathSegment in that place.
const (
	pathCredential   = "{wstoken}"
	localPathSegment = "chat"
)

// CodexRefreshPath is where a Codex chat on its person's subscription renews its sign-in. Codex can
// send no header there, so SAM's endpoint takes the workspace credential in the query.
const CodexRefreshPath = "/codex-refresh"

// aiRoutes is every call the listener forwards to SAM's AI proxy, by path. The credential it adds is
// the workspace's, not one for AI calls alone, so nothing is forwarded by prefix: a path the
// harnesses do not need is not reachable through here.
var aiRoutes = map[string]string{
	"/ai/anthropic/v1/messages":              http.MethodPost,
	"/ai/anthropic/v1/messages/count_tokens": http.MethodPost,
	"/ai/v1/responses":                       http.MethodPost,
	"/ai/v1/chat/completions":                http.MethodPost,
	"/ai/v1/models":                          http.MethodGet,

	"/ai/proxy/" + localPathSegment + "/anthropic/v1/messages":              http.MethodPost,
	"/ai/proxy/" + localPathSegment + "/anthropic/v1/messages/count_tokens": http.MethodPost,
	"/ai/proxy/" + localPathSegment + "/openai/v1/responses":                http.MethodPost,
	"/ai/proxy/" + localPathSegment + "/openai/v1/chat/completions":         http.MethodPost,
}

// ownKeyPathPrefix starts the local path of every own-key call.
const ownKeyPathPrefix = aiPathPrefix + "proxy/" + localPathSegment + "/"

// AIBaseURL is the address a coding agent uses in place of base, the AI proxy address SAM returned
// with the chat's AI key (https://api.<domain>/ai/anthropic, https://api.<domain>/ai/v1, or a
// pathCredential address).
func (p *Proxy) AIBaseURL(base string) (string, error) {
	u, err := parseEndpoint(base)
	if err != nil {
		return "", err
	}
	return strings.TrimSuffix(p.URL(), Path) + localAIPath(u.Path), nil
}

// CodexRefreshURL is the address Codex uses in place of SAM's refresh endpoint.
func (p *Proxy) CodexRefreshURL() string { return strings.TrimSuffix(p.URL(), Path) + CodexRefreshPath }

// CodexRefreshURLAt is CodexRefreshURL with the chat's own path segment, for a listener with
// Config.AIAdmit, which checks it.
func (p *Proxy) CodexRefreshURLAt(segment string) string { return p.CodexRefreshURL() + "/" + segment }

func localAIPath(upstreamPath string) string {
	return strings.ReplaceAll(strings.TrimRight(upstreamPath, "/"), pathCredential, localPathSegment)
}

// aiTarget resolves an AI call to SAM's address and credential, or to the refusal to answer with.
// Only calls below the base SAM returned for this chat are forwarded, so a chat on one provider's
// route cannot use the other's. keyChecked: Config.AIAdmit already found the chat's own key on the
// call, so the fixed stand-in is not looked for.
func aiTarget(r *http.Request, upstream Upstream, keyChecked bool) (forwardTarget, *refusal) {
	method, known := aiRoutes[r.URL.Path]
	if !known || method != r.Method {
		return forwardTarget{}, &refusal{status: http.StatusNotFound, message: "not found"}
	}
	// Codex chats in one workspace share config.toml, so a chat holding its person's own key can be
	// pointed at this address for a moment. Its call must fail, not run on SAM's credential and SAM's
	// bill. An own-key call does not use SAM's credential for its model; SAM took any key there.
	if !keyChecked && !strings.HasPrefix(r.URL.Path, ownKeyPathPrefix) && presentsAnotherKey(r.Header) {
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
	call, below := strings.CutPrefix(r.URL.Path, localAIPath(endpoint.Path)+"/")
	if !below {
		return forwardTarget{}, &refusal{status: http.StatusNotFound, message: "not found"}
	}
	target := url.URL{Scheme: endpoint.Scheme, Host: endpoint.Host, RawQuery: r.URL.RawQuery,
		Path: strings.ReplaceAll(strings.TrimRight(endpoint.Path, "/"), pathCredential, token) + "/" + call}
	if strings.Contains(endpoint.Path, pathCredential) {
		return forwardTarget{url: &target, token: token, tokenInURL: true}, nil
	}
	return forwardTarget{url: &target, token: token}, nil
}

// codexRefreshTarget resolves a Codex sign-in renewal to SAM's endpoint with the credential in the
// query. The client's own query is dropped: Codex sends none, and SAM reads the credential there.
func codexRefreshTarget(r *http.Request, upstream Upstream) (forwardTarget, *refusal) {
	if r.Method != http.MethodPost {
		return forwardTarget{}, &refusal{status: http.StatusNotFound, message: "not found"}
	}
	var address, token string
	ok := false
	if upstream != nil {
		address, token, ok = upstream()
	}
	if !ok || token == "" {
		return forwardTarget{}, &refusal{status: http.StatusServiceUnavailable, message: "this chat does not renew a Codex sign-in"}
	}
	endpoint, err := parseEndpoint(address)
	if err != nil {
		return forwardTarget{}, &refusal{status: http.StatusServiceUnavailable, message: "this chat's Codex renewal address is unusable", err: err}
	}
	endpoint.RawQuery = url.Values{"token": {token}}.Encode()
	return forwardTarget{url: endpoint, token: token, tokenInURL: true}, nil
}

// withholdForeignAnswer keeps an address that contains the credential from the agent. SAM's own answers
// never show their address and its errors are JSON, but something in front of SAM can answer instead: a
// redirect repeats the address in Location, and an error or challenge page may repeat it in its text.
// Those become a fixed error, and a header that repeats the credential is dropped. Answers to calls
// whose credential travels in a header pass unchanged.
func (p *Proxy) withholdForeignAnswer(res *http.Response) error {
	target := res.Request.Context().Value(targetKey{}).(forwardTarget)
	if !target.tokenInURL {
		return nil
	}
	for name, values := range res.Header {
		if strings.Contains(strings.Join(values, "\n"), target.token) {
			delete(res.Header, name)
		}
	}
	mediaType, _, _ := mime.ParseMediaType(res.Header.Get("Content-Type"))
	var why string
	switch {
	case res.StatusCode >= 300 && res.StatusCode < 400:
		why = "redirect"
	case res.Header.Get("Cf-Mitigated") != "":
		why = "challenge"
	case mediaType == "text/html":
		why = "page"
	case res.StatusCode >= 400 && mediaType != "application/json":
		why = "error that is not JSON"
	default:
		return nil
	}
	p.log.Warn("samtools: answer withheld, it is not SAM's own", "port", p.port, "status", res.StatusCode, "kind", why)
	_ = res.Body.Close()
	if res.StatusCode < 400 {
		res.StatusCode = http.StatusBadGateway
	}
	const body = "{\"error\":\"SAM's API did not answer this call itself\"}\n"
	header := http.Header{"Content-Type": {"application/json"}}
	if retry := res.Header.Get("Retry-After"); retry != "" {
		header.Set("Retry-After", retry)
	}
	res.Status, res.Header, res.Trailer = "", header, nil
	res.ContentLength = int64(len(body))
	res.Body = io.NopCloser(strings.NewReader(body))
	return nil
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
// Authorization, which the listener replaces with its own or removes.
func dropClientCredentials(h http.Header) {
	for name := range h {
		switch lower := strings.ToLower(name); {
		case lower == "cookie", lower == "proxy-authorization", lower == "x-api-key", lower == "api-key",
			strings.HasPrefix(lower, "cf-aig-"): // Cloudflare AI Gateway's own credential and routing headers
			delete(h, name)
		}
	}
}
