// Package samtools serves one chat's SAM tools (the sam-mcp server) on an address only that
// chat's coding agent can reach, and adds the chat's SAM tools token to every request it
// forwards to the control plane. The coding agent is configured with the local address and no
// token, so nothing it can print, or be talked into sending, carries a SAM credential.
//
// Who may call is decided by the kernel, not by anything in the request: on a rented VM the
// listener is opened inside the devcontainer's network namespace (listenInNamespace), so only
// processes in that container can connect to it. The request carries no credential; whatever
// can reach the listener acts as the chat. Every path that could relay traffic to a port inside
// the container (workspace port URLs, local forward) refuses this listener's port by identity
// (server/proxy_guard.go).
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
	"sync/atomic"
	"time"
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
	// Listen opens the listener for a namespace path. Nil uses the real namespace listener; tests
	// that cannot enter a namespace (no CAP_SYS_ADMIN) supply a loopback one.
	Listen func(namespacePath string) (net.Listener, error)
}

// Proxy is one chat's listener. Close it when the chat's host stops or its container changes.
type Proxy struct {
	listener  net.Listener
	server    *http.Server
	port      int
	namespace string
	requests  atomic.Int64
	closeOnce sync.Once
}

// Open starts a proxy on 127.0.0.1 inside the network namespace at namespacePath (a path such as
// /proc/<pid>/ns/net), or in this process's own namespace when namespacePath is empty.
func Open(cfg Config, namespacePath string, upstream Upstream) (*Proxy, error) {
	if upstream == nil {
		return nil, errors.New("samtools: upstream is required")
	}
	if cfg.Transport == nil {
		return nil, errors.New("samtools: transport is required")
	}
	var (
		listener net.Listener
		err      error
	)
	switch {
	case cfg.Listen != nil:
		listener, err = cfg.Listen(namespacePath)
	case namespacePath == "":
		listener, err = net.Listen("tcp", "127.0.0.1:0")
	default:
		listener, err = listenInNamespace(namespacePath)
	}
	if err != nil {
		return nil, err
	}
	port := listener.Addr().(*net.TCPAddr).Port
	p := &Proxy{listener: listener, port: port, namespace: namespacePath}
	p.server = &http.Server{
		Handler:           p.handler(cfg.Transport, upstream),
		ReadHeaderTimeout: cfg.ReadHeaderTimeout,
		// No read, write or idle timeout: a tool call may stream for as long as the control plane
		// lets it, and the coding agent's own timeouts and cancellation end it.
	}
	go func() {
		if err := p.server.Serve(listener); err != nil && !errors.Is(err, http.ErrServerClosed) {
			slog.Warn("samtools: proxy stopped serving", "port", port, "error", err)
		}
	}()
	return p, nil
}

// URL is the address written into the coding agent's MCP configuration.
func (p *Proxy) URL() string { return "http://127.0.0.1:" + strconv.Itoa(p.port) + Path }

// Port is the listener's port inside its namespace.
func (p *Proxy) Port() int { return p.port }

// Namespace is the namespace path the listener was opened in; empty means this process's own.
func (p *Proxy) Namespace() string { return p.namespace }

// Requests counts the requests this proxy forwarded or refused.
func (p *Proxy) Requests() int64 { return p.requests.Load() }

// Close stops the listener and ends in-flight requests.
func (p *Proxy) Close() error {
	var err error
	p.closeOnce.Do(func() { err = p.server.Close() })
	return err
}

// Shutdown stops accepting and waits for in-flight requests until ctx ends.
func (p *Proxy) Shutdown(ctx context.Context) error {
	var err error
	p.closeOnce.Do(func() { err = p.server.Shutdown(ctx) })
	return err
}

func (p *Proxy) handler(transport http.RoundTripper, upstream Upstream) http.Handler {
	reverse := &httputil.ReverseProxy{
		Transport: transport,
		// -1 flushes every write at once, so a streamed answer reaches the agent as it arrives.
		// ReverseProxy already does this for text/event-stream; -1 covers any other streamed type.
		FlushInterval: -1,
		Rewrite: func(r *httputil.ProxyRequest) {
			target := r.In.Context().Value(targetKey{}).(forwardTarget)
			r.Out.URL = target.url
			r.Out.Host = target.url.Host
			r.Out.Header.Set("Authorization", "Bearer "+target.token)
			// Rewrite starts from a copy of the client's headers; these must not travel upstream.
			r.Out.Header.Del("Cookie")
			r.Out.Header.Del("Proxy-Authorization")
		},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			if errors.Is(err, context.Canceled) {
				return // the agent went away; nobody is listening for the answer
			}
			slog.Warn("samtools: control plane did not answer", "port", p.port, "error", err)
			writeError(w, http.StatusBadGateway, "SAM could not be reached")
		},
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p.requests.Add(1)
		if !p.localHost(r.Host) {
			writeError(w, http.StatusForbidden, "unexpected host")
			return
		}
		// A browser always sends Origin on cross-origin and non-GET requests; the coding agent's MCP
		// client never does. Refusing it keeps a web page (DNS rebinding, a preview the agent opens)
		// from being steered at this listener.
		if r.Header.Get("Origin") != "" {
			writeError(w, http.StatusForbidden, "browser requests are not accepted")
			return
		}
		rest, ok := forwardedPath(r.URL.Path)
		if !ok {
			writeError(w, http.StatusNotFound, "not found")
			return
		}
		endpoint, token, ok := upstream()
		if !ok || token == "" {
			writeError(w, http.StatusServiceUnavailable, "this chat has no SAM tools access")
			return
		}
		target, err := upstreamURL(endpoint, rest, r.URL.RawQuery)
		if err != nil {
			slog.Error("samtools: chat's SAM tools endpoint is unusable", "port", p.port, "error", err)
			writeError(w, http.StatusServiceUnavailable, "this chat's SAM tools endpoint is unusable")
			return
		}
		ctx := context.WithValue(r.Context(), targetKey{}, forwardTarget{url: target, token: token})
		reverse.ServeHTTP(w, r.WithContext(ctx))
	})
}

type targetKey struct{}

type forwardTarget struct {
	url   *url.URL
	token string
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

// upstreamURL joins the chat's endpoint (https://api.<domain>/mcp) with the path below Path.
func upstreamURL(endpoint, rest, rawQuery string) (*url.URL, error) {
	base, err := url.Parse(endpoint)
	if err != nil {
		return nil, err
	}
	if base.Scheme != "https" || base.Host == "" || base.User != nil {
		return nil, fmt.Errorf("endpoint must be an https URL without credentials")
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
