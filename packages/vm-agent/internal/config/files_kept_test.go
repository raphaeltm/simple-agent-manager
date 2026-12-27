package config

import "testing"

// Without it a backup would be unpacked over the newer files of a chat that slept here.
func TestLoadWorkspaceFilesKept(t *testing.T) {
	t.Setenv("CONTROL_PLANE_URL", "https://api.example.com")
	t.Setenv("WORKSPACE_ID", "test-workspace")
	for value, want := range map[string]bool{"true": true, "false": false, "": false} {
		t.Setenv("WORKSPACE_FILES_KEPT", value)
		if cfg, err := Load(); err != nil || cfg.WorkspaceFilesKept != want {
			t.Errorf("%q: %v, %v", value, cfg, err)
		}
	}
}
