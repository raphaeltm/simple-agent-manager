package server

import "testing"

func TestIsValidContainerID(t *testing.T) {
	t.Parallel()

	tests := []struct {
		id    string
		valid bool
	}{
		// Valid Docker hex IDs
		{"abcdef123456", true}, // 12-char short ID
		{"abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcd", true}, // 64-char full ID
		// Valid Docker container names
		{"container-123", true},
		{"my_container.name", true},
		{"devcontainer-ws-1", true},
		// Invalid
		{"", false},
		{"; rm -rf /", false},
		{"$(whoami)", false},
		{"`whoami`", false},
		{"container\nname", false},
		{"container name", false}, // spaces not allowed
	}

	for _, tc := range tests {
		got := isValidContainerID(tc.id)
		if got != tc.valid {
			t.Errorf("isValidContainerID(%q) = %v, want %v", tc.id, got, tc.valid)
		}
	}
}
