package config

import (
	"strings"
	"testing"
)

func TestVMAgentSocketMustBeAnAbsolutePath(t *testing.T) {
	t.Setenv("CONTROL_PLANE_URL", "https://api.example.com")
	t.Setenv("WORKSPACE_ID", "ws-123")
	t.Setenv("VM_AGENT_SOCKET", "/opt/sam/chats/3/run/local.sock")
	loaded, err := Load()
	if err != nil || loaded.Socket != "/opt/sam/chats/3/run/local.sock" {
		t.Fatalf("Load did not read VM_AGENT_SOCKET: %+v, %v", loaded, err)
	}
	// Startup validates what it loaded (main_credentials.go).
	cfg := validConfig()
	cfg.Socket = "run/local.sock"
	if err := cfg.Validate(); err == nil || !strings.Contains(err.Error(), "VM_AGENT_SOCKET") {
		t.Fatalf("a relative socket path was accepted: %v", err)
	}
	cfg.Socket = "/opt/sam/chats/3/run/local.sock"
	if err := cfg.Validate(); err != nil {
		t.Fatalf("an absolute socket path was refused: %v", err)
	}
	cfg.Socket = ""
	if err := cfg.Validate(); err != nil {
		t.Fatalf("no socket (every runtime but a Mac chat) was refused: %v", err)
	}
}
