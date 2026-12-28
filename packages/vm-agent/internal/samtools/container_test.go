package samtools

import (
	"context"
	"os"
	"path/filepath"
	"testing"
)

// The inspector must ask docker exactly for the container's PID: any other format string makes
// every start fall back to the direct configuration. The fake docker answers only that question.
func TestDockerInspectorAsksForTheContainerPID(t *testing.T) {
	dir := t.TempDir()
	docker := filepath.Join(dir, "docker")
	script := `#!/bin/sh
if [ "$1" = inspect ] && [ "$2" = --format ] && [ "$3" = '{{.State.Pid}}' ] && [ "$4" = container-1 ] && [ $# -eq 4 ]; then
  printf '4242\n'
  exit 0
fi
echo "unexpected: $*" >&2
exit 1
`
	if err := os.WriteFile(docker, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	pid, err := DockerInspector(docker)(context.Background(), "container-1")
	if err != nil || pid != 4242 {
		t.Fatalf("pid %d err %v, want 4242", pid, err)
	}
	if _, err := DockerInspector(docker)(context.Background(), "container-2"); err == nil {
		t.Fatal("a failed inspect returned no error")
	}
}
