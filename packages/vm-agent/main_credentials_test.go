package main

import (
	"os"
	"os/exec"
	"runtime"
	"strings"
	"testing"

	"github.com/workspace/vm-agent/internal/childenv"
	"github.com/workspace/vm-agent/internal/config"
)

// The helper runs in its own process, because marking a process non-dumpable
// cannot be undone and would change the test binary for every other test.
func TestProtectControlPlaneCredentialsHelper(t *testing.T) {
	role := os.Getenv("SAM_PROTECT_HELPER_ROLE")
	if role == "" {
		t.Skip("helper process only")
	}
	cfg, err := loadAgentConfig()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.CallbackToken == "" {
		t.Fatal("configuration lost the callback token it needs for its own callbacks")
	}
	dumpable, err := childenv.Dumpable()
	if err != nil {
		t.Fatal(err)
	}
	out, err := exec.Command("/bin/sh", "-c", "env").Output()
	if err != nil {
		t.Fatal(err)
	}
	_, stillSet := os.LookupEnv("CALLBACK_TOKEN")
	os.Stdout.WriteString("dumpable=" + boolText(dumpable) + "\n")
	os.Stdout.WriteString("process_has_token=" + boolText(stillSet) + "\n")
	os.Stdout.WriteString("child_has_token=" + boolText(strings.Contains(string(out), "CALLBACK_TOKEN=")) + "\n")
	os.Stdout.WriteString("child_liveness=" + boolText(strings.Contains(string(out), "SAM_CHILD_ENV_LIVENESS=present")) + "\n")
}

func boolText(v bool) string {
	if v {
		return "yes"
	}
	return "no"
}

func TestProtectControlPlaneCredentials(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("checks the Linux dumpable flag; the Mac is TestAccountsOnARealMac")
	}
	for _, tc := range []struct {
		role         string
		wantDumpable string
	}{
		{role: config.RoleStandalone, wantDumpable: "no"},
		// Workspace mode keeps the token on the host, outside every devcontainer:
		// the process stays dumpable, but its children still get no credential.
		{role: config.RoleWorkspace, wantDumpable: "yes"},
	} {
		t.Run(tc.role, func(t *testing.T) {
			cmd := exec.Command(os.Args[0], "-test.run=^TestProtectControlPlaneCredentialsHelper$", "-test.v")
			cmd.Env = append(os.Environ(),
				"SAM_PROTECT_HELPER_ROLE="+tc.role,
				"NODE_ROLE="+tc.role,
				"NODE_ID=node-test",
				"CONTROL_PLANE_URL=https://api.example.com",
				"CALLBACK_TOKEN=fake-node-credential-for-child-env-tests",
				"SAM_CHILD_ENV_LIVENESS=present",
			)
			out, err := cmd.CombinedOutput()
			if err != nil {
				t.Fatalf("helper failed: %v\n%s", err, out)
			}
			got := string(out)
			for _, want := range []string{
				"dumpable=" + tc.wantDumpable,
				"process_has_token=no",
				"child_has_token=no",
				"child_liveness=yes",
			} {
				if !strings.Contains(got, want) {
					t.Fatalf("helper output missing %q:\n%s", want, got)
				}
			}
		})
	}
}
