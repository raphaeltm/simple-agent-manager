//go:build integration

package acp

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/config"
)

const agentCopyTestLabel = "sam-agent-copy-test"

// A VM prepares one copy at a time, under one container name.
var agentCopyTestPrepare sync.Mutex

// preparedCopies prepares a real copy as a rented VM does.
func preparedCopies(t *testing.T, spec agentCopySpec) *AgentCopies {
	t.Helper()
	requireDockerAvailable(t)
	if out, err := exec.Command("docker", "pull", "-q", config.DefaultDevcontainerImage).CombinedOutput(); err != nil {
		t.Fatalf("pull: %v: %s", err, out)
	}
	copies := NewAgentCopies(AgentCopyConfig{Dir: filepath.Join(t.TempDir(), "copies"),
		PrepareTimeout: config.DefaultAgentCopyPrepareTimeout, InstallTimeout: config.DefaultAgentCopyInstallTimeout})
	ctx, cancel := context.WithTimeout(context.Background(), copies.cfg.PrepareTimeout)
	defer cancel()
	agentCopyTestPrepare.Lock()
	defer agentCopyTestPrepare.Unlock()
	started := time.Now()
	size, err := copies.prepare(ctx, "docker", spec)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("%s: prepared %d MB in %v", spec.agent, size>>20, time.Since(started).Round(time.Millisecond))
	return copies
}

// Stopping the VM agent ends the throwaway container, which would otherwise work on by itself.
func TestIntegration_AgentCopy_StopRemovesTheContainer(t *testing.T) {
	requireDockerAvailable(t)
	agentCopyTestPrepare.Lock()
	defer agentCopyTestPrepare.Unlock()
	copies := NewAgentCopies(AgentCopyConfig{Dir: filepath.Join(t.TempDir(), "copies"), PrepareTimeout: config.DefaultAgentCopyPrepareTimeout})
	container := func(flag string) string {
		out, err := exec.Command("docker", "ps", flag, "--filter", "name=^"+agentCopyContainer+"$").CombinedOutput()
		if err != nil {
			t.Fatalf("docker ps: %v: %s", err, out)
		}
		return strings.TrimSpace(string(out))
	}
	copies.prepareInBackground("docker", agentCopySpec{agent: "sleeper", prepare: "sleep 300"})
	for deadline := time.Now().Add(5 * time.Minute); container("-q") == ""; time.Sleep(200 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("the throwaway container did not start")
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), config.DefaultGracefulShutdownTimeout)
	defer cancel()
	started := time.Now()
	copies.Stop(ctx)
	t.Logf("stopped in %v", time.Since(started).Round(time.Millisecond))
	if left := container("-aq"); left != "" {
		t.Fatalf("still there: %s", left)
	}
}

func dockerSh(t *testing.T, container, user, script string) (string, error) {
	t.Helper()
	out, err := exec.Command("docker", "exec", "-u", user, container, "sh", "-c", script).CombinedOutput()
	return strings.TrimSpace(string(out)), err
}

func mustDockerSh(t *testing.T, container, user, script string) string {
	t.Helper()
	out, err := dockerSh(t, container, user, script)
	if err != nil {
		t.Fatalf("%s: %v: %s", script, err, out)
	}
	return out
}

func copyTarget(container string, info agentCommandInfo, spec agentCopySpec, network func() error) agentInstallTarget {
	return agentInstallTarget{dockerPath: "docker", containerID: container, spec: spec, network: network,
		installed: func() error {
			return exec.Command("docker", "exec", container, "sh", "-c", agentInstalledCheckScript(info)).Run()
		}}
}

func ensureSource(t *testing.T, copies *AgentCopies, target agentInstallTarget, want string) {
	t.Helper()
	started := time.Now()
	source, err := copies.ensure(context.Background(), target)
	if err != nil || source != want {
		t.Fatalf("source %q, %v; want %q", source, err, want)
	}
	t.Logf("%s in %v", source, time.Since(started).Round(time.Millisecond))
}

func TestIntegration_AgentCopy_RealAgents(t *testing.T) {
	for _, tc := range []struct{ agent, version string }{
		{"claude-code", "claude --version"},
		{"openai-codex", "codex --version"},
	} {
		t.Run(tc.agent, func(t *testing.T) {
			t.Parallel()
			info := getAgentCommandInfo(tc.agent, "api-key")
			spec, ok := npmAgentCopy(info)
			if !ok {
				t.Fatal("no copy for this agent")
			}
			copies := preparedCopies(t, spec)
			noNetworkInstall := func() error { return fmt.Errorf("the network install ran") }
			start := func(t *testing.T, image string, args ...string) string {
				return mustStartContainer(t, image, agentCopyTestLabel, "true", args...)
			}
			initialize := `(echo '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{}}}'; sleep 5) | timeout 20 ` + info.command + ` 2>/dev/null | head -1`

			// Without a network, and as the user the agent runs as.
			for _, user := range []string{"node", "root"} {
				t.Run("offline_"+user, func(t *testing.T) {
					container := start(t, config.DefaultDevcontainerImage, "--network", "none", "-u", user)
					ensureSource(t, copies, copyTarget(container, info, spec, noNetworkInstall), agentSourceCopy)
					t.Log(mustDockerSh(t, container, user, tc.version))
					if out, _ := dockerSh(t, container, user, initialize); !strings.Contains(out, "agentCapabilities") {
						t.Fatalf("the agent does not answer: %s", out)
					}
					if left := mustDockerSh(t, container, "root", `ls -A "$(npm root -g)" | grep sam-agent-copy || true`); left != "" {
						t.Fatalf("staging left behind: %s", left)
					}
				})
			}

			t.Run("containers_do_not_share_files", func(t *testing.T) {
				first := start(t, config.DefaultDevcontainerImage, "--privileged")
				second := start(t, config.DefaultDevcontainerImage)
				ensureSource(t, copies, copyTarget(first, info, spec, noNetworkInstall), agentSourceCopy)
				ensureSource(t, copies, copyTarget(second, info, spec, noNetworkInstall), agentSourceCopy)
				mustDockerSh(t, first, "root", `find "$(npm root -g)" -name package.json -path '*agentclientprotocol*' -exec sh -c 'echo changed > "$1"' _ {} \;`)
				check := exec.Command("docker", "exec", first, "sh", "-c", agentInstalledCheckScript(info))
				if check.Run() == nil {
					t.Fatal("the change had no effect in its own container")
				}
				mustDockerSh(t, second, "node", agentInstalledCheckScript(info))
				third := start(t, config.DefaultDevcontainerImage, "--network", "none")
				ensureSource(t, copies, copyTarget(third, info, spec, noNetworkInstall), agentSourceCopy)
			})

			// The copy replaces another version of its packages, as npm does: an older one, or the one
			// of an agent that updated itself. Later starts then find the pinned version.
			t.Run("older_version_and_update", func(t *testing.T) {
				container := start(t, config.DefaultDevcontainerImage)
				name := info.portablePackages[1][:strings.LastIndex(info.portablePackages[1], "@")]
				older := fmt.Sprintf(`p="$(npm root -g)/%s"; mkdir -p "$p"; echo '{"version":"0.0.1"}' > "$p/package.json"; echo old > "$p/old-file"`, name)
				mustDockerSh(t, container, "root", older)
				ensureSource(t, copies, copyTarget(container, info, spec, noNetworkInstall), agentSourceCopy)
				mustDockerSh(t, container, "root", fmt.Sprintf(`[ ! -e "$(npm root -g)/%s/old-file" ]`, name))
				mustDockerSh(t, container, "node", "npm ls -g --depth 0 "+name)
				ensureSource(t, copies, copyTarget(container, info, spec, noNetworkInstall), agentSourcePresent)
				at := strings.LastIndex(info.portablePackages[0], "@")
				mustDockerSh(t, container, "root", fmt.Sprintf(`grep -rlF --exclude-dir=node_modules %[2]s "$(npm root -g)/%[1]s" | xargs sed -i 's/%[2]s/999.0.0/g'`,
					info.portablePackages[0][:at], info.portablePackages[0][at+1:]))
				ensureSource(t, copies, copyTarget(container, info, spec, noNetworkInstall), agentSourceCopy)
				ensureSource(t, copies, copyTarget(container, info, spec, noNetworkInstall), agentSourcePresent)
			})

			t.Run("command_of_the_repository_is_kept", func(t *testing.T) {
				container := start(t, config.DefaultDevcontainerImage)
				own := `"$(npm prefix -g)/bin/` + info.command + `"`
				mustDockerSh(t, container, "root", `printf '#!/bin/sh\necho own\n' > `+own+`; chmod +x `+own)
				reached := false
				_, _ = copies.ensure(context.Background(), copyTarget(container, info, spec, func() error { reached = true; return nil }))
				if out := mustDockerSh(t, container, "node", own); out != "own" || !reached {
					t.Fatalf("own command: %q, network install reached: %v", out, reached)
				}
			})

			// These get the ordinary install, untouched by the attempt.
			for name, image := range map[string]string{"musl": "node:22-alpine", "no_node": "debian:bookworm-slim", "old_node": "node:18-bookworm-slim"} {
				t.Run(name, func(t *testing.T) {
					container := start(t, image)
					target := copyTarget(container, info, spec, func() error { return nil })
					if err := copies.copyInto(context.Background(), copies.find(spec), target); !errors.Is(err, errAgentCopyNotForContainer) {
						t.Fatalf("copying gave %v, want a refusal", err)
					}
					ensureSource(t, copies, target, agentSourceNetwork)
					if out, err := exec.Command("docker", "diff", container).CombinedOutput(); err != nil || len(out) != 0 {
						t.Fatalf("the container was changed: %v: %s", err, out)
					}
				})
			}
		})
	}
}

// A workspace that builds images on this VM can take over an image's local name, also that of the
// default image. Here it is another image, because other tests use the default one meanwhile.
func TestIntegration_AgentCopy_IgnoresALocalImageWithTheSameName(t *testing.T) {
	requireDockerAvailable(t)
	const image = "alpine:3.21"
	build := exec.Command("docker", "build", "-q", "-t", image, "-")
	build.Stdin = strings.NewReader("FROM alpine:3.22\nRUN touch /another-image\n")
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("build: %v: %s", err, out)
	}
	run := func(image, path string) error {
		return exec.Command("docker", "run", "--rm", "--pull", "never", image, "ls", path).Run()
	}
	if err := run(image, "/another-image"); err != nil {
		t.Fatalf("the local name was not taken over: %v", err)
	}
	pulled, err := pullImageByDigest(context.Background(), "docker", image)
	if err != nil {
		t.Fatal(err)
	}
	if err := run(pulled, "/etc/alpine-release"); err != nil {
		t.Fatalf("%s does not run: %v", pulled, err)
	}
	if run(pulled, "/another-image") == nil {
		t.Fatal("the local image was used")
	}
}

// The runtime comes from a SAM installation. Without its API origin, a stand-in of one file goes
// through the same scripts for the workspace container.
func TestIntegration_AgentCopy_CodexRuntime(t *testing.T) {
	t.Parallel()
	origin, check := os.Getenv("SAM_TEST_CODEX_RUNTIME_ORIGIN"), codexC2CandidateCheck
	standIn := origin == ""
	if standIn {
		origin, check = "https://api.example.com", "[ -f "+codexC2ReleaseRoot+"/marker ]"
	}
	spec, err := codexRuntimeCopy(origin, config.DefaultCodexRuntimeInstallTimeout, config.DefaultCodexRuntimeInstallKillGrace)
	if err != nil {
		t.Fatal(err)
	}
	if standIn {
		spec.prepare = "set -eu; mkdir -p " + codexC2ReleaseRoot + "; touch " + codexC2ReleaseRoot + "/marker; tar -c -C /opt " + filepath.Base(codexC2ReleaseRoot)
	}
	copies := preparedCopies(t, spec)
	target := func(container string, network func() error) agentInstallTarget {
		return agentInstallTarget{dockerPath: "docker", containerID: container, spec: spec, network: network,
			installed: func() error {
				return exec.Command("docker", "exec", container, "bash", "-c", check).Run()
			}}
	}
	for _, user := range []string{"node", "root"} {
		container := mustStartContainer(t, config.DefaultDevcontainerImage, agentCopyTestLabel, "true", "--network", "none", "-u", user)
		ensureSource(t, copies, target(container, func() error { return fmt.Errorf("the network install ran") }), agentSourceCopy)
		if out := mustDockerSh(t, container, "root", "ls -d /opt/.sam-agent-copy.* 2>/dev/null; find "+codexC2ReleaseRoot+" ! -user 0 -o -type f -perm /022"); out != "" {
			t.Fatalf("left behind, or not protected: %s", out)
		}
	}
	for name, prepare := range map[string]string{
		"another runtime":  "mkdir -p " + codexC2ReleaseRoot + "; touch " + codexC2ReleaseRoot + "/theirs",
		"unprotected /opt": "chmod 777 /opt",
		"no find to check": "chmod 777 /opt; mv \"$(command -v find)\" /usr/bin/not-find",
	} {
		container := mustStartContainer(t, config.DefaultDevcontainerImage, agentCopyTestLabel, "true")
		mustDockerSh(t, container, "root", prepare)
		before := mustDockerSh(t, container, "root", "ls -lRa /opt")
		ensureSource(t, copies, target(container, func() error { return nil }), agentSourceNetwork)
		if after := mustDockerSh(t, container, "root", "ls -lRa /opt"); after != before {
			t.Fatalf("%s: changed: %s", name, after)
		}
	}
}
