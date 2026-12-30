package netns

import (
	"context"
	"strings"
	"testing"
)

func TestDialContextRefusesNamesAndOtherNetworks(t *testing.T) {
	target := Target{Path: "/nonexistent", ID: "0:0"}
	cases := []struct {
		name, network, address, want string
	}{
		{"host name", "tcp", "localhost:80", "IP literal"},
		{"no port", "tcp", "10.0.0.2", "missing port"},
		{"udp", "udp", "10.0.0.2:53", "only tcp"},
		{"unix", "unix", "/run/x.sock", "only tcp"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			conn, err := DialContext(context.Background(), target, tc.network, tc.address)
			if conn != nil {
				_ = conn.Close()
				t.Fatal("dial succeeded")
			}
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("error = %v, want one containing %q", err, tc.want)
			}
		})
	}
}

func TestListenRefusesNamesAndOtherNetworks(t *testing.T) {
	target := Target{Path: "/nonexistent", ID: "0:0"}
	for _, tc := range []struct{ network, address, want string }{
		{"tcp", "localhost:0", "IP literal"},
		{"udp", "0.0.0.0:0", "only tcp"},
	} {
		l, err := Listen(target, tc.network, tc.address)
		if l != nil {
			_ = l.Close()
			t.Fatal("listen succeeded")
		}
		if err == nil || !strings.Contains(err.Error(), tc.want) {
			t.Fatalf("error = %v, want one containing %q", err, tc.want)
		}
	}
}
