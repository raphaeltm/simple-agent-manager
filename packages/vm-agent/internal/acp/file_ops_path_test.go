package acp

import (
	"os"
	"path/filepath"
	"testing"

	acpsdk "github.com/coder/acp-go-sdk"
)

// fakeDockerRunningLocally puts a `docker` on PATH that drops `exec -i <container>` and runs the
// rest of the command in dir, so the real cat and tee see the exact arguments the agent passes.
func fakeDockerRunningLocally(t *testing.T, dir string) {
	t.Helper()
	bin := t.TempDir()
	script := "#!/bin/sh\nshift 3\ncd \"$FAKE_DOCKER_DIR\" || exit 1\nexec \"$@\"\n"
	if err := writeExecFixture(filepath.Join(bin, "docker"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	t.Setenv("FAKE_DOCKER_DIR", dir)
}

func pathTestClient() *sessionHostClient {
	return &sessionHostClient{
		host: &SessionHost{
			config: SessionHostConfig{
				GatewayConfig: GatewayConfig{
					ContainerResolver: func() (string, error) { return "test-container", nil },
				},
			},
		},
	}
}

// The agent's file read and write must read a path that starts with "-" as a path.
func TestTextFileOpsReadALeadingDashPathAsAPath(t *testing.T) {
	for _, bin := range []string{"cat", "tee"} {
		if _, err := os.Stat("/usr/bin/" + bin); err != nil {
			if _, err := os.Stat("/bin/" + bin); err != nil {
				t.Skipf("%s is required", bin)
			}
		}
	}
	dir := t.TempDir()
	fakeDockerRunningLocally(t, dir)
	client := pathTestClient()

	if _, err := client.WriteTextFile(t.Context(), acpsdk.WriteTextFileRequest{Path: "-a", Content: "written\n"}); err != nil {
		t.Fatalf("WriteTextFile(-a): %v", err)
	}
	data, err := os.ReadFile(filepath.Join(dir, "-a"))
	if err != nil || string(data) != "written\n" {
		t.Fatalf("file -a after WriteTextFile: %q %v", data, err)
	}

	if err := os.WriteFile(filepath.Join(dir, "-n"), []byte("read me\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	got, err := client.ReadTextFile(t.Context(), acpsdk.ReadTextFileRequest{Path: "-n"})
	if err != nil || got.Content != "read me\n" {
		t.Fatalf("ReadTextFile(-n): %q %v", got.Content, err)
	}

	// Control: an ordinary path works the same way.
	if _, err := client.WriteTextFile(t.Context(), acpsdk.WriteTextFileRequest{Path: "plain.txt", Content: "plain\n"}); err != nil {
		t.Fatalf("WriteTextFile(plain.txt): %v", err)
	}
	if got, err := client.ReadTextFile(t.Context(), acpsdk.ReadTextFileRequest{Path: "plain.txt"}); err != nil || got.Content != "plain\n" {
		t.Fatalf("ReadTextFile(plain.txt): %q %v", got.Content, err)
	}
}
