package server

import (
	"context"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"os"

	"github.com/workspace/vm-agent/internal/peercred"
)

// localSocketKey marks a request that arrived on the agent's own unix socket (config.Socket), from
// a caller the kernel says is this agent's user. Like tunnelIngressKey it lives in the request
// context, where nothing on the connection can set it.
type localSocketKey struct{}

func markLocalSocket(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), localSocketKey{}, true)))
	})
}

// isLocalSocketRequest reports whether the request came over the agent's own socket.
func isLocalSocketRequest(r *http.Request) bool {
	marked, _ := r.Context().Value(localSocketKey{}).(bool)
	return marked
}

// listenOnLocalSocket replaces the main TCP listener on a Mac that a person added. Every chat there
// is a user of its own on one shared loopback, so a port proves nothing: another chat can bind it
// while this agent restarts, and then receives what this chat's helpers send. The socket lives in
// the chat's run folder, which only the chat's user (and root) may enter, so no other chat can put
// one there or connect to it. The listener also asks the kernel who connects and closes anyone but
// this agent's own user, so a link or an inherited descriptor cannot widen that.
func listenOnLocalSocket(path string) (net.Listener, error) {
	// One that an earlier run left would be in the way.
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	listener, err := net.Listen("unix", path)
	if err != nil {
		return nil, err
	}
	if err := os.Chmod(path, 0o600); err != nil {
		_ = listener.Close()
		return nil, err
	}
	return &ownUserListener{Listener: listener, user: os.Geteuid(), peerUser: peercred.User}, nil
}

// ownUserListener accepts only connections whose caller the kernel reports as user.
type ownUserListener struct {
	net.Listener
	user     int
	peerUser func(*net.UnixConn) (int, error)
}

func (l *ownUserListener) Accept() (net.Conn, error) {
	for {
		conn, err := l.Listener.Accept()
		if err != nil {
			return nil, err
		}
		unixConn, ok := conn.(*net.UnixConn)
		if !ok {
			_ = conn.Close()
			continue
		}
		caller, err := l.peerUser(unixConn)
		switch {
		case err != nil:
			slog.Warn("agent socket: refused a caller whose user the kernel did not report",
				"ownUid", l.user, "error", err, "action", "rejected")
		case caller != l.user:
			slog.Warn("agent socket: refused a caller that is not this chat's user",
				"callerUid", caller, "ownUid", l.user, "action", "rejected")
		default:
			return conn, nil
		}
		_ = conn.Close()
	}
}
