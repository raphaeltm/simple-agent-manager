// Package chatengine is what the agent binary does inside the service of a chat's own Docker on a
// person's Linux machine (internal/machine, chat_docker_engine.go). It runs as the chat's user or, inside the
// chat's own namespaces, as their root, and never with a right over the machine.
package chatengine

// The arguments that make the agent binary do one of these jobs. Only the chat's service uses them.
const (
	// EnterCommand starts RootlessKit under the SELinux context the service names.
	EnterCommand = "chat-engine-enter"
	// DaemonCommand prepares the chat's namespaces and becomes its Docker daemon.
	DaemonCommand = "chat-engine-daemon"
)

const (
	// Inside is where the service sees the agent binary, and where a link with the name below makes
	// it the port proxy: Docker calls that program with arguments of its own.
	Inside    = "/sam/vm-agent"
	PortProxy = "sam-port-proxy"
	// StateDir is RootlessKit's, in the folder of the chat's Docker.
	StateDir = "/engine/run/rootlesskit"
	// ControlSocket answers whoever wants a port passed on.
	ControlSocket = StateDir + "/api.sock"
)
