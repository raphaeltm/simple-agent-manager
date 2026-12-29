package server

import (
	"context"
	"fmt"
	"net"
	"net/http"

	"github.com/workspace/vm-agent/internal/netns"
)

// WorkspaceNetwork names the network namespace a node's container addresses live in,
// when it is not the agent's own. On a node whose workspaces run on the Docker user's
// daemon that is RootlessKit's namespace (rootlessdocker.Host). The caller closes each
// target it gets.
type WorkspaceNetwork interface {
	NetworkNamespace() (netns.Target, error)
}

type workspaceNetworkBox struct {
	network   WorkspaceNetwork
	transport *http.Transport
}

// SetWorkspaceNetwork makes the port proxy, the local forward and expose_port's
// listening check reach container addresses inside network's namespace. Nodes on
// root's daemon never call it, and those paths keep dialing from the agent's own
// namespace with the default transport.
func (s *Server) SetWorkspaceNetwork(network WorkspaceNetwork) {
	if network == nil {
		s.workspaceNetwork.Store(nil)
		return
	}
	box := &workspaceNetworkBox{network: network}
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.DialContext = func(ctx context.Context, network, address string) (net.Conn, error) {
		return box.dial(ctx, network, address)
	}
	box.transport = transport
	s.workspaceNetwork.Store(box)
}

// The namespace is resolved again for every connection, so a restarted daemon is
// followed and a namespace that changed between resolving and entering is refused.
func (b *workspaceNetworkBox) dial(ctx context.Context, network, address string) (net.Conn, error) {
	target, err := b.network.NetworkNamespace()
	if err != nil {
		return nil, fmt.Errorf("workspace network namespace: %w", err)
	}
	defer target.Close()
	return netns.DialContext(ctx, target, network, address)
}

// dialWorkspace connects to a container address.
func (s *Server) dialWorkspace(ctx context.Context, network, address string) (net.Conn, error) {
	if box := s.workspaceNetwork.Load(); box != nil {
		return box.dial(ctx, network, address)
	}
	return (&net.Dialer{}).DialContext(ctx, network, address)
}

// workspaceProxyTransport is the transport for proxies to container addresses: nil,
// meaning http.DefaultTransport, unless the containers live in another namespace.
func (s *Server) workspaceProxyTransport() http.RoundTripper {
	if box := s.workspaceNetwork.Load(); box != nil {
		return box.transport
	}
	return nil
}

// sharedWorkspaceNamespaceID names the namespace that the node's containers live in when it is
// not the agent's own (acp.SamToolsConfig.SharedNamespaceID): "" on a node on root's daemon.
func (s *Server) sharedWorkspaceNamespaceID() (string, error) {
	box := s.workspaceNetwork.Load()
	if box == nil {
		return "", nil
	}
	target, err := box.network.NetworkNamespace()
	if err != nil {
		return "", err
	}
	_ = target.Close()
	return target.ID, nil
}
