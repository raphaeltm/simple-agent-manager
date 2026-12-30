package machine

import (
	"path/filepath"
	"strings"
	"testing"
)

// A Mac chat's agent listens on a socket in the chat's own run folder (closed to every other user),
// next to the socket the machine service reaches it on, instead of on a port another chat could take.
func TestAMacChatsAgentListensOnASocketInItsOwnRunFolder(t *testing.T) {
	r := newMacRig(t)
	r.create(t, "WS1")
	r.runs(t, "WS1")
	r.create(t, "WS2")
	r.runs(t, "WS2")
	accounts := accountLauncher{r.layout}
	sockets := map[string]string{}
	for _, id := range []string{"WS1", "WS2"} {
		at, err := accounts.Prepare(t.Context(), r.layout.SlotDir(id))
		if err != nil {
			t.Fatal(err)
		}
		socket, tunnel := envValue(at.Env, "VM_AGENT_SOCKET"), envValue(at.Env, "VM_AGENT_TUNNEL_SOCKET")
		if tunnel == "" {
			t.Fatalf("%s: the machine service's socket is missing, so this is not a Mac chat: %v", id, at.Env)
		}
		if socket == "" || filepath.Dir(socket) != filepath.Dir(tunnel) || socket == tunnel {
			t.Fatalf("%s: agent socket %q is not its own file in the run folder of %q", id, socket, tunnel)
		}
		sockets[id] = socket
	}
	if sockets["WS1"] == sockets["WS2"] {
		t.Fatalf("two chats share an agent socket: %q", sockets["WS1"])
	}
	// On a real machine the path must fit in a socket address (104 bytes on macOS).
	real := accountLauncher{Layout{Root: DefaultRoot}}
	if path := filepath.Join(filepath.Dir(real.socket(999)), "local.sock"); len(path) >= 104 {
		t.Fatalf("socket path too long: %q", path)
	}
}

func envValue(env []string, name string) string {
	for _, entry := range env {
		if value, ok := strings.CutPrefix(entry, name+"="); ok {
			return value
		}
	}
	return ""
}
