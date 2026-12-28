package machine

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestTheMacServiceRunsAtFullSpeed(t *testing.T) {
	if definition := (launchdService{}).Definition(Layout{Root: "/x"}); !strings.Contains(definition, "<key>ProcessType</key><string>Interactive</string>") {
		t.Errorf("macOS would limit the processor and disk time of every chat:\n%s", definition)
	}
}

func TestAnUpdateRenewsTheServiceDefinition(t *testing.T) {
	path := filepath.Join(t.TempDir(), "service.plist")
	if err := renewDefinition(path, "new"); err == nil {
		t.Error("a service that nobody installed got a definition")
	}
	if err := os.WriteFile(path, []byte("old"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := renewDefinition(path, "new"); err != nil {
		t.Fatal(err)
	}
	after, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(path); string(got) != "new" || after.Mode().Perm() != 0o644 {
		t.Errorf("definition %q with mode %v", got, after.Mode())
	}
	if err := renewDefinition(path, "new"); err != nil {
		t.Fatal(err)
	}
	if again, err := os.Stat(path); err != nil || !os.SameFile(after, again) {
		t.Errorf("a current definition was written again: %v", err)
	}
}
