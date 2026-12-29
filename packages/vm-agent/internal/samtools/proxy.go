// Package samtools serves one chat's SAM tools (the sam-mcp server) on an address only that
// chat's coding agent can reach, and adds the chat's SAM tools token to every request it
// forwards to the control plane. The coding agent is configured with the local address and no
// token (or a stand-in SAM refuses, see Config.Admit), so nothing it can print, or be talked into
// sending, carries the SAM tools token.
//
// On a rented VM who may call is decided by the kernel, not by anything in the request: the
// listener is opened inside the devcontainer's network namespace (listenInNamespace), so only
// processes in that namespace can connect to it: the container, and any sidecar a compose file
// joins to the container's network. The request carries no credential; whatever can reach the
// listener acts as the chat. Where the listener's address is one other accounts can reach as well
// (a Mac's loopback), the owner of the listener also sets Config.Admit, which refuses a request
// that does not present the chat's own stand-in (internal/machine/sam_tools_caller.go). Every path that could relay traffic to a port inside
// the container (workspace port URLs, local forward) refuses this listener's port by identity
// (server/proxy_guard.go).
//
// The same listener carries the chat's AI calls when the chat uses SAM's AI proxy (ai_route.go):
// the agent then holds a worthless stand-in for its AI key, and the workspace credential the AI
// proxy expects is added here. So does a Codex chat's sign-in renewal on its person's subscription.
package samtools

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/workspace/vm-agent/internal/netns"
)

// Path is the local path the coding agent calls. SAM's endpoint is https://api.<domain>/mcp; the
// proxy forwards this path and everything below it (webhook claims live at /mcp/webhook-claims/:id)
// and nothing else.
const Path = "/mcp"

// Upstream is the chat's SAM tools endpoint and token, read for every request so that a renewed
// or rotated token is used from the next request on, without restarting the coding agent.
// ok is false when the chat has no SAM tools entry any more.
type Upstream func() (endpoint string, token string, ok bool)

// Config holds what every proxy on this agent shares.
type Config struct {
	// Transport carries forwarded requests to the control plane.
	Transport http.RoundTripper
	// ReadHeaderTimeout bounds how long a local client may take to send request headers.
	ReadHeaderTimeout time.Duration
	// IdleTimeout closes a keep-alive connection that sends no new request for this long. Zero
	// leaves idle connections open.
	IdleTimeout time.Duration
	// Listen opens the listener for a namespace path on 127.0.0.1:port (0: any free port). Nil uses
	// the real namespace listener; tests that cannot enter a namespace (no CAP_SYS_ADMIN) supply a
	// loopback one.
	Listen func(namespacePath string, port int) (net.Listener, error)
	// AI is the chat's SAM AI proxy base URL and credential, read for every request like Upstream.
	// Nil, or ok false, means the chat's AI calls do not go through this listener.
	AI Upstream
	// CodexRefresh is SAM's address for renewing the chat's Codex sign-in, and its credential, read
	// for every request. Nil, or ok false, means the chat has none to renew.
	CodexRefresh Upstream
	// Logger carries the chat's identity on every line this proxy logs. Nil uses slog's default.
	Logger *slog.Logger
	// Admit, when set, decides whether a request that passed the other checks may be forwarded; an
	// error refuses it with 401 before anything reaches the control plane, and Admit records why.
	// Nil admits whatever can reach the listener: on a rented VM the network namespace decides.
	Admit func(*http.Request) error
	// AIAdmit, when set, decides in Admit's place whether an AI call or a Codex sign-in renewal may be
	// forwarded: the call must present the chat's own key, which a listener that several chats can
	// reach gives each chat (internal/machine/sam_tools_ai.go), instead of the fixed AIStandInKey.
	// Renewals then come at CodexRefreshPath followed by the chat's own path segment, which Codex,
	// sending no header there, carries instead. Nil keeps the fixed stand-in and the plain path.
	AIAdmit func(*http.Request) error
}

// Proxy is one chat's listener. Close it when the chat's host stops or its container changes.
type Proxy struct {
	server *http.Server
	// listener is closed by Close itself: http.Server tracks a listener only once Serve, which runs
	// on its own goroutine, has started, so a Close before then would leave the port bound for a
	// moment and a reopen at the same port would fail.
	listener  net.Listener
	port      int
	log       *slog.Logger
	closeOnce sync.Once
}

// ErrNamespaceChanged means the namespace found at a container's namespace path is no longer the
// one that was resolved for it: the container ended and its PID now belongs to another process.
var ErrNamespaceChanged = netns.ErrNamespaceChanged

// Open starts a proxy on 127.0.0.1 inside the container network namespace ns, or in this process's
// own namespace when ns.Path is empty. The namespace actually entered must still have ns.ID, so a
// container that ended after it was resolved cannot leave the listener in another process's
// namespace (ErrNamespaceChanged).
func Open(cfg Config, ns ContainerNamespace, upstream Upstream) (*Proxy, error) {
	return OpenAt(cfg, ns, 0, upstream)
}

// OpenAt is Open on a given port of 127.0.0.1 (0: any free port). A listener that must keep its
// address across a restart of the namespace's owner, whose agents were told that address, reopens
// at its recorded port.
func OpenAt(cfg Config, ns ContainerNamespace, port int, upstream Upstream) (*Proxy, error) {
	if port < 0 || port > 65535 {
		return nil, errors.New("samtools: port out of range")
	}
	if upstream == nil {
		return nil, errors.New("samtools: upstream is required")
	}
	if cfg.Transport == nil {
		return nil, errors.New("samtools: transport is required")
	}
	if ns.Path != "" && ns.ID == "" {
		return nil, errors.New("samtools: namespace identity is required")
	}
	var (
		listener net.Listener
		err      error
	)
	switch {
	case cfg.Listen != nil:
		listener, err = cfg.Listen(ns.Path, port)
	case ns.Path == "":
		listener, err = net.Listen("tcp", loopbackAddress(port))
	default:
		listener, err = listenInNamespace(ns.Path, ns.ID, port)
	}
	if err != nil {
		return nil, err
	}
	port = listener.Addr().(*net.TCPAddr).Port
	log := cfg.Logger
	if log == nil {
		log = slog.Default()
	}
	p := &Proxy{port: port, log: log, listener: listener}
	p.server = &http.Server{
		Handler:           p.handler(cfg, upstream),
		ReadHeaderTimeout: cfg.ReadHeaderTimeout,
		IdleTimeout:       cfg.IdleTimeout,
		// No read or write timeout: a tool call may stream for as long as the control plane lets
		// it, and the coding agent's own timeouts and cancellation end it.
	}
	go func() {
		if err := p.server.Serve(listener); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Warn("samtools: proxy stopped serving", "port", port, "error", err)
		}
	}()
	return p, nil
}

func loopbackAddress(port int) string { return "127.0.0.1:" + strconv.Itoa(port) }

// URL is the address written into the coding agent's MCP configuration.
func (p *Proxy) URL() string { return "http://127.0.0.1:" + strconv.Itoa(p.port) + Path }

// Port is the listener's port inside its namespace.
func (p *Proxy) Port() int { return p.port }

// Close stops the listener and ends in-flight requests.
func (p *Proxy) Close() error {
	var err error
	p.closeOnce.Do(func() {
		err = p.server.Close()
		if closeErr := p.listener.Close(); closeErr != nil && !errors.Is(closeErr, net.ErrClosed) && err == nil {
			err = closeErr
		}
	})
	return err
}

func (p *Proxy) handler(cfg Config, upstream Upstream) http.Handler {
	reverse := &httputil.ReverseProxy{
		Transport: cfg.Transport,
		// -1 flushes every write at once, so a streamed answer reaches the agent as it arrives.
		// ReverseProxy already does this for text/event-stream; -1 covers any other streamed type.
		FlushInterval: -1,
		Rewrite: func(r *httputil.ProxyRequest) {
			target := r.In.Context().Value(targetKey{}).(forwardTarget)
			r.Out.URL = target.url
			r.Out.Host = target.url.Host
			// Rewrite starts from a copy of the client's headers; no credential in it may travel upstream.
			dropClientCredentials(r.Out.Header)
			r.Out.Header.Del("Authorization")
			if !target.tokenInURL {
				r.Out.Header.Set("Authorization", "Bearer "+target.token)
			}
			// Nothing here needs a protocol upgrade, and an accepted one would be a raw connection
			// opened with the added credential.
			r.Out.Header.Del("Connection")
			r.Out.Header.Del("Upgrade")
		},
		ModifyResponse: p.withholdForeignAnswer,
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			if errors.Is(err, context.Canceled) {
				return // the agent went away; nobody is listening for the answer
			}
			p.log.Warn("samtools: control plane did not answer", "port", p.port, "error", err)
			writeError(w, http.StatusBadGateway, "SAM could not be reached")
		},
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if message := p.refuseCaller(r); message != "" {
			writeError(w, http.StatusForbidden, message)
			return
		}
		ai := strings.HasPrefix(r.URL.Path, aiPathPrefix)
		renewal := r.URL.Path == CodexRefreshPath || (cfg.AIAdmit != nil && strings.HasPrefix(r.URL.Path, CodexRefreshPath+"/"))
		// Every route admits only what Admit admits, unless AIAdmit decides for the AI and renewal
		// routes, whose callers present the chat's own key instead.
		admit := cfg.Admit
		if (ai || renewal) && cfg.AIAdmit != nil {
			admit = cfg.AIAdmit
		}
		if admit != nil && admit(r) != nil {
			writeError(w, http.StatusUnauthorized, "this chat's SAM tools refused the caller")
			return
		}
		var target forwardTarget
		var refused *refusal
		switch {
		case ai:
			target, refused = aiTarget(r, cfg.AI, cfg.AIAdmit != nil)
		case renewal:
			// The renewal path ends in the chat's own segment, which admits the caller: it is a
			// secret, so nothing here may log r.URL.Path or put it in an answer.
			target, refused = codexRefreshTarget(r, cfg.CodexRefresh)
		default:
			target, refused = samToolsTarget(r, upstream)
		}
		if refused != nil {
			if refused.err != nil {
				p.log.Error("samtools: request not forwarded", "port", p.port, "reason", refused.message, "error", refused.err)
			}
			writeError(w, refused.status, refused.message)
			return
		}
		// The upstream transport may still be reading the request body when SAM's answer starts.
		// Without full duplex, writing the answer's headers makes the server discard and close
		// that body under the transport, which then drops the upstream connection and cuts the
		// answer off part-way.
		if err := http.NewResponseController(w).EnableFullDuplex(); err != nil {
			p.log.Debug("samtools: full duplex unavailable", "port", p.port, "error", err)
		}
		ctx := context.WithValue(r.Context(), targetKey{}, target)
		reverse.ServeHTTP(w, r.WithContext(ctx))
	})
}

// refuseCaller says why a request did not come from the chat's own agent, or "" when it may have.
func (p *Proxy) refuseCaller(r *http.Request) string {
	if !p.localHost(r.Host) {
		return "unexpected host"
	}
	// A browser always sends Origin on cross-origin and non-GET requests; the coding agent's MCP
	// client never does. Refusing it keeps a web page (DNS rebinding, a preview the agent opens)
	// from being steered at this listener.
	if r.Header.Get("Origin") != "" {
		return "browser requests are not accepted"
	}
	// The coding agent calls this address directly. A request a relay carried here (the owner's
	// local forward sets these) is not the chat's own, so it does not get the chat's token.
	if relayed(r.Header) {
		return "relayed requests are not accepted"
	}
	return ""
}

type targetKey struct{}

// forwardTarget is where a request goes and the credential it goes with: a bearer header, or part of
// SAM's address when tokenInURL is set, so url must never be logged.
type forwardTarget struct {
	url        *url.URL
	token      string
	tokenInURL bool
}

// refusal is the answer to a request that is not forwarded. err, when set, is logged.
type refusal struct {
	status  int
	message string
	err     error
}

// samToolsTarget resolves a SAM tools call to the chat's endpoint and token.
func samToolsTarget(r *http.Request, upstream Upstream) (forwardTarget, *refusal) {
	rest, ok := forwardedPath(r.URL.Path)
	if !ok {
		return forwardTarget{}, &refusal{status: http.StatusNotFound, message: "not found"}
	}
	endpoint, token, ok := upstream()
	if !ok || token == "" {
		return forwardTarget{}, &refusal{status: http.StatusServiceUnavailable, message: "this chat has no SAM tools access"}
	}
	target, err := upstreamURL(endpoint, rest, r.URL.RawQuery)
	if err != nil {
		return forwardTarget{}, &refusal{status: http.StatusServiceUnavailable, message: "this chat's SAM tools endpoint is unusable", err: err}
	}
	return forwardTarget{url: target, token: token}, nil
}

// relayed reports whether a request names an earlier hop.
func relayed(h http.Header) bool {
	return h.Get("X-Forwarded-Host") != "" || h.Get("X-Forwarded-For") != "" || h.Get("Forwarded") != ""
}

// localHost accepts only the Host values an MCP client configured with URL() sends.
func (p *Proxy) localHost(host string) bool {
	port := strconv.Itoa(p.port)
	return host == "127.0.0.1:"+port || host == "localhost:"+port
}

// forwardedPath returns the part of path below Path, or false for any other path. Paths that would
// mean something else after cleaning are refused: the control plane must see the same path the
// check saw.
func forwardedPath(path string) (string, bool) {
	if path == Path {
		return "", true
	}
	rest, ok := strings.CutPrefix(path, Path+"/")
	if !ok || rest == "" || strings.ContainsAny(rest, "\\%") {
		return "", false
	}
	for _, segment := range strings.Split(rest, "/") {
		if segment == "" || segment == "." || segment == ".." {
			return "", false
		}
	}
	return rest, true
}

// UsableEndpoint reports whether endpoint is one the proxy will forward to: an https URL with a
// host and no credentials in it.
func UsableEndpoint(endpoint string) bool {
	_, err := parseEndpoint(endpoint)
	return err == nil
}

func parseEndpoint(endpoint string) (*url.URL, error) {
	base, err := url.Parse(endpoint)
	if err != nil {
		return nil, err
	}
	if base.Scheme != "https" || base.Host == "" || base.User != nil {
		return nil, fmt.Errorf("endpoint must be an https URL without credentials")
	}
	return base, nil
}

// upstreamURL joins the chat's endpoint (https://api.<domain>/mcp) with the path below Path.
func upstreamURL(endpoint, rest, rawQuery string) (*url.URL, error) {
	base, err := parseEndpoint(endpoint)
	if err != nil {
		return nil, err
	}
	target := *base
	if rest != "" {
		target.Path = strings.TrimRight(base.Path, "/") + "/" + rest
		target.RawPath = ""
	}
	target.RawQuery = rawQuery
	target.Fragment = ""
	return &target, nil
}

func writeError(w http.ResponseWriter, status int, message string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = fmt.Fprintf(w, "{\"error\":%q}\n", message)
}
