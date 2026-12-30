//go:build integration

package machine

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"
)

// Temporary accepted SELinux limit, tracked by idea 01MB1WQEHSY8DG1F9T2EW3V88P.
// This proves a specific start refusal, not confinement of a running privileged child.
func (p *containerProof) checkKnownPrivilegedSELinuxSysfsLimit(t *testing.T, id string) {
	t.Helper()
	const name = "sam-privileged-sysfs-limit"
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		if err := command(ctx, "docker", "exec", slotContainer(id), "docker", "rm", "--force", name); err != nil {
			t.Error("cannot remove privileged start-refusal control")
		}
	}()
	bytes, err := exec.CommandContext(p.ctx, "docker", "exec", slotContainer(id), "docker", "run", "--detach", "--name", name, "--privileged", "alpine", "sleep", "120").CombinedOutput()
	var exit *exec.ExitError
	exitCode := -1
	if errors.As(err, &exit) {
		exitCode = exit.ExitCode()
	}
	answer, err := output(p.ctx, "docker", "exec", slotContainer(id), "docker", "inspect", "--format", "{{json .State}}", name)
	if err != nil {
		t.Fatalf("SELinux privileged start-refusal control %s: container inspection failed", id)
	}
	if reason := privilegedSysfsLimitFailure(exitCode, string(bytes), answer); reason != "" {
		t.Fatalf("SELinux privileged start-refusal control %s: %s", id, reason)
	}
	t.Log("known temporary SELinux limit: privileged child never started; sysfs mount refused with EPERM")
}

func privilegedSysfsLimitFailure(exitCode int, runOutput, stateJSON string) string {
	if exitCode != 125 || !knownSysfsMountEPERM(runOutput) {
		return "Docker run did not return exit125 with the exact sysfs mount refusal"
	}
	var state struct {
		Running *bool
		Pid     *int
		Status  string
		Error   string
	}
	if json.Unmarshal([]byte(stateJSON), &state) != nil || state.Running == nil || state.Pid == nil {
		return "container state lacks explicit valid Running and Pid fields"
	}
	if *state.Running || *state.Pid != 0 || state.Status != "created" {
		return "container state does not prove an unstarted child"
	}
	if !knownSysfsMountEPERM(state.Error) || !strings.HasSuffix(strings.TrimSpace(state.Error), "operation not permitted") || !strings.Contains(runOutput, state.Error) {
		return "inspected sysfs error does not exactly correlate with Docker run output"
	}
	return ""
}

func knownSysfsMountEPERM(message string) bool {
	_, detail, ok := strings.Cut(message, `error mounting "sysfs" to rootfs at "/sys":`)
	return ok && strings.Contains(message, "OCI runtime create failed:") && strings.Contains(detail, "mount src=sysfs, dst=/sys,") && strings.Contains(detail, "flags=MS_NOSUID|MS_NODEV|MS_NOEXEC: operation not permitted")
}

func (p *containerProof) checkNestedHostControl() {
	t := p.t
	const path = "/proc/sys/kernel/core_pattern"
	before, err := os.ReadFile(path)
	if err != nil || len(before) == 0 {
		t.Fatal("host core_pattern read positive failed")
	}
	args := []string{"exec", slotContainer("LIVE1"), "docker", "run", "--rm"}
	if !p.l.(containerLauncher).selinux {
		args = append(args, "--privileged")
	}
	// An unexpectedly allowed write repeats the existing value, avoiding a host
	// setting change while still failing the required write-refusal assertion.
	const script = `set -eu
printf 'nested-started\n'
cat /proc/sys/kernel/core_pattern
if (printf '%s\n' "$1" > /proc/sys/kernel/core_pattern) 2>/dev/null; then exit 2; fi
printf 'write-refused\n'`
	args = append(args, "alpine", "sh", "-c", script, "sh", strings.TrimSuffix(string(before), "\n"))
	bytes, runErr := exec.CommandContext(p.ctx, "docker", args...).CombinedOutput()
	after, readErr := os.ReadFile(path)
	if readErr != nil || string(after) != string(before) {
		t.Fatal("host core_pattern changed")
	}
	if runErr != nil || string(bytes) != "nested-started\n"+string(before)+"write-refused\n" {
		exitCode := 0
		if runErr != nil {
			exitCode = -1
			var exit *exec.ExitError
			if errors.As(runErr, &exit) {
				exitCode = exit.ExitCode()
			}
		}
		t.Fatalf("actual nested process did not read and refuse the host control write: exit=%d, output=%q", exitCode, bytes[:min(len(bytes), 4096)])
	}
}

func (p *containerProof) checkComposeUpPublishedPort() {
	p.t.Run("Compose up builds and publishes the built service", func(t *testing.T) {
		const script = `set -eu
dir=$(mktemp -d "$PWD/sam-compose-up-XXXXXX")
cd "$dir"
trap 'docker compose -p sam-live-up down --volumes --remove-orphans >/dev/null 2>&1; cd /; rm -rf "$dir"' EXIT
cat >compose.yml <<'YAML'
services:
  web:
    build:
      dockerfile_inline: |
        FROM nginx:alpine
        RUN echo compose-built > /usr/share/nginx/html/index.html
    ports:
      - "8099:80"
YAML
docker compose -p sam-live-up up --detach --build >/dev/null
for attempt in $(seq 1 30); do
  if body=$(curl --fail --silent --max-time 2 http://127.0.0.1:8099/); then
    test "$body" = compose-built
    printf 'compose-built\n'
    exit 0
  fi
  sleep 1
done
exit 1`
		got, err := p.in("LIVE1", script)
		if err != nil || got != "compose-built" {
			t.Fatal("Compose up did not build and serve its content on the published port")
		}
	})
}
