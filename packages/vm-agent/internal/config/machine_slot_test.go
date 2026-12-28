package config

import "testing"

// The machine service starts every slot agent with its broker socket (internal/machine/slots.go
// environment) and no other runtime gets one, so that variable alone marks a slot.
func TestLoadMarksAMachineSlotByItsBrokerSocket(t *testing.T) {
	for _, tc := range []struct {
		name   string
		socket string
		want   bool
	}{
		{"slot", "/run/sam/slot-ws-123/broker.sock", true},
		{"blank", "   ", false},
		{"absent", "", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("CONTROL_PLANE_URL", "https://api.example.com")
			t.Setenv("WORKSPACE_ID", "ws-123")
			t.Setenv("NODE_ROLE", "standalone")
			t.Setenv(EnvSlotBrokerSocket, tc.socket)
			cfg, err := Load()
			if err != nil {
				t.Fatalf("Load: %v", err)
			}
			if cfg.MachineSlot != tc.want {
				t.Fatalf("MachineSlot = %v, want %v", cfg.MachineSlot, tc.want)
			}
		})
	}
}
