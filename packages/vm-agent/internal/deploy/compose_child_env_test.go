package deploy

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// Compose interpolates ${VAR} from its environment, so a compose file from a
// workspace could read anything the VM agent passes it. Both compose call
// sites must leave the agent's control-plane credential out, and keep the rest.
func TestComposeCommandsDoNotPassControlPlaneCredentials(t *testing.T) {
	const credential = "fake-node-credential-for-child-env-tests"
	t.Setenv("CALLBACK_TOKEN", credential)
	t.Setenv("BOOTSTRAP_TOKEN", credential)
	t.Setenv("SAM_CHILD_ENV_LIVENESS", "present")

	dir := t.TempDir()
	disk, err := NewDiskState(filepath.Join(dir, "state"))
	if err != nil {
		t.Fatalf("NewDiskState: %v", err)
	}
	dump := filepath.Join(dir, "env")
	script := writeComposeScript(t, `env >> '`+dump+`'
echo '---' >> '`+dump+`'
case "$*" in
  *" ps --format json"*) echo '{"Name":"web-1","Service":"web","State":"running"}' ;;
esac`)
	engine := NewEngine(disk, nil, EngineConfig{ComposeCmd: script, ComposeProjectName: "p"})
	interpolation := map[string]string{"APP_SETTING": "kept"}

	if err := engine.runCompose(context.Background(), "compose.yaml", interpolation, "up", "-d"); err != nil {
		t.Fatalf("runCompose: %v", err)
	}
	if _, _, err := engine.inspectServicesWithRaw(context.Background(), 1, interpolation); err != nil {
		t.Fatalf("inspectServices: %v", err)
	}

	data, err := os.ReadFile(dump)
	if err != nil {
		t.Fatal(err)
	}
	runs := strings.Split(strings.TrimSuffix(string(data), "---\n"), "---\n")
	if len(runs) != 2 {
		t.Fatalf("expected both compose commands to run, got %d", len(runs))
	}
	for i, env := range runs {
		if !strings.Contains(env, "SAM_CHILD_ENV_LIVENESS=present") || !strings.Contains(env, "APP_SETTING=kept") {
			t.Fatalf("compose run %d lost its environment", i)
		}
		if strings.Contains(env, credential) || strings.Contains(env, "CALLBACK_TOKEN=") {
			t.Fatalf("compose run %d inherited the control-plane credential", i)
		}
	}
}
