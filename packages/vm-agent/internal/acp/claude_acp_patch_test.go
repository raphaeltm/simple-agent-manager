package acp

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

type claudePatchFixture struct {
	bin, pkg, npmLog string
}

// newClaudePatchFixture lays out a global npm install the way npm does: the
// package under lib/node_modules and bin/claude-agent-acp a symlink to its
// dist/index.js. npm itself is a stub that records any call and fails, so a test
// fails if the patch path ever reinstalls. The companion CLI reports the pin.
func newClaudePatchFixture(t *testing.T) claudePatchFixture {
	t.Helper()
	dir := t.TempDir()
	f := claudePatchFixture{bin: filepath.Join(dir, "bin"), npmLog: filepath.Join(dir, "npm.log")}
	f.pkg = filepath.Join(dir, "lib", "node_modules", "@agentclientprotocol", "claude-agent-acp")
	for _, d := range []string{f.bin, filepath.Join(f.pkg, "dist")} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink(filepath.Join(f.pkg, "dist", "index.js"), filepath.Join(f.bin, "claude-agent-acp")); err != nil {
		t.Fatal(err)
	}
	scripts := map[string]string{
		"npm":    "echo \"$@\" >> '" + f.npmLog + "'\nexit 97",
		"claude": "printf '%s\\n' '" + claudeCodeMinVersion + " (Claude Code)'",
	}
	for name, body := range scripts {
		if err := os.WriteFile(filepath.Join(f.bin, name), []byte("#!/bin/sh\n"+body+"\n"), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", f.bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	return f
}

// installStock copies a real stock package into the fixture and links the
// dependencies installed beside it so the adapter can run.
func (f claudePatchFixture) installStock(t *testing.T, stock string) {
	t.Helper()
	if err := os.RemoveAll(f.pkg); err != nil {
		t.Fatal(err)
	}
	if out, err := exec.Command("cp", "-R", stock, f.pkg).CombinedOutput(); err != nil {
		t.Fatalf("copy stock package: %v %s", err, out)
	}
	if err := os.Symlink(filepath.Join(stock, "..", ".."), filepath.Join(f.pkg, "node_modules")); err != nil {
		t.Fatal(err)
	}
}

func (f claudePatchFixture) version(t *testing.T) string {
	t.Helper()
	out, err := exec.Command("claude-agent-acp", "--version").CombinedOutput()
	if err != nil {
		t.Fatalf("version: %v %s", err, out)
	}
	return strings.TrimSpace(string(out))
}

func (f claudePatchFixture) assertNoNpm(t *testing.T) {
	t.Helper()
	if calls, err := os.ReadFile(f.npmLog); err == nil {
		t.Fatalf("patch path ran npm: %s", calls)
	}
}

func ensureClaudeInstalled(t *testing.T) error {
	t.Helper()
	host := NewSessionHost(SessionHostConfig{GatewayConfig: GatewayConfig{ProcessLauncher: LocalLauncher{}}})
	t.Cleanup(host.Stop)
	return host.ensureAgentInstalled(context.Background(), getAgentCommandInfo("claude-code", "api-key"))
}

// An adapter that is runnable but cannot be patched (another build here) still
// starts: no reinstall, no error, files untouched. Its version stays stock, so
// the steering gate keeps it on the next-turn queue.
func TestClaudeStartSurvivesUnpatchableAdapter(t *testing.T) {
	f := newClaudePatchFixture(t)
	agentSrc := "const STEER_PRIORITY_NOW = \"now\";\n// another build\n"
	index := "#!/bin/sh\nprintf '%s\\n' '" + strings.TrimPrefix(claudeACPInstallPackage, "@agentclientprotocol/claude-agent-acp@") + "'\n"
	for path, body := range map[string]string{
		filepath.Join(f.pkg, "dist", "acp-agent.js"): agentSrc,
		filepath.Join(f.pkg, "dist", "index.js"):     index,
		filepath.Join(f.pkg, "package.json"):         "{\n  \"version\": \"0.102.0\",\n}\n",
	} {
		if err := os.WriteFile(path, []byte(body), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := ensureClaudeInstalled(t); err != nil {
		t.Fatalf("unpatchable adapter blocked agent start: %v", err)
	}
	f.assertNoNpm(t)
	if got, _ := os.ReadFile(filepath.Join(f.pkg, "dist", "acp-agent.js")); string(got) != agentSrc {
		t.Fatalf("unknown adapter modified: %s", got)
	}
	out, err := exec.Command(localShellPath, "-c", claudeACPPatchScript).CombinedOutput()
	if err == nil || !strings.Contains(string(out), "acp-agent.js has sha256") {
		t.Fatalf("patch accepted an unknown adapter: err=%v %s", err, out)
	}
}

// Drives the real start path against the real stock 0.102.0 package: an
// existing stock install is upgraded in place on start, without npm. Set
// SAM_CLAUDE_ACP_STOCK_PACKAGE to an unmodified
// `npm install @agentclientprotocol/claude-agent-acp@0.102.0` package directory.
func TestClaudeStartPatchesStockAdapterInPlace(t *testing.T) {
	stock := os.Getenv("SAM_CLAUDE_ACP_STOCK_PACKAGE")
	if stock == "" {
		t.Skip("set SAM_CLAUDE_ACP_STOCK_PACKAGE to the stock claude-agent-acp 0.102.0 package directory")
	}
	f := newClaudePatchFixture(t)
	f.installStock(t, stock)
	if got := f.version(t); got != "0.102.0" {
		t.Fatalf("fixture is not stock: %q", got)
	}
	for round := 0; round < 2; round++ { // the second start is a no-op on patched files
		if err := ensureClaudeInstalled(t); err != nil {
			t.Fatalf("start %d: %v", round, err)
		}
		if got := f.version(t); got != claudeACPSteerSafeVersion {
			t.Fatalf("start %d: version = %q, want %q", round, got, claudeACPSteerSafeVersion)
		}
	}
	f.assertNoNpm(t)
	agent, _ := os.ReadFile(filepath.Join(f.pkg, "dist", "acp-agent.js"))
	if !strings.Contains(string(agent), "const STEER_PRIORITY_NOW = \"next\";\n") {
		t.Fatal("patched adapter still steers at priority now")
	}
	// A reinstall over the patched copy (stock files again) is patched on next start.
	f.installStock(t, stock)
	if err := ensureClaudeInstalled(t); err != nil {
		t.Fatal(err)
	}
	if got := f.version(t); got != claudeACPSteerSafeVersion {
		t.Fatalf("after reinstall: version = %q", got)
	}
}

// The devcontainer path (production VMs): once the installed check passes
// inside the container, the patch runs there as root through docker exec, and
// Claude still starts when the patch cannot apply. docker is a stub that logs
// its arguments and runs the command locally against the fixture.
func TestClaudeDevcontainerStartPatchesAsRoot(t *testing.T) {
	f := newClaudePatchFixture(t)
	index := "#!/bin/sh\nprintf '%s\\n' '" + strings.TrimPrefix(claudeACPInstallPackage, "@agentclientprotocol/claude-agent-acp@") + "'\n"
	for path, body := range map[string]string{
		filepath.Join(f.pkg, "dist", "acp-agent.js"): "// another build\n",
		filepath.Join(f.pkg, "dist", "index.js"):     index,
		filepath.Join(f.pkg, "package.json"):         "{}\n",
	} {
		if err := os.WriteFile(path, []byte(body), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	dockerLog := filepath.Join(t.TempDir(), "docker.log")
	docker := "#!/bin/sh\n" +
		"[ \"$1\" = exec ] || exit 1\nshift\n" +
		"user=default\n" +
		"while [ \"$#\" -gt 0 ]; do case \"$1\" in -u) user=$2; shift 2 ;; -*) shift ;; *) break ;; esac; done\n" +
		"container=$1\nshift\n" +
		"case \"$*\" in *'Claude ACP patch'*) kind=patch ;; *'claude-agent-acp --version'*) kind=check ;; *) kind=other ;; esac\n" +
		"echo \"$container $user $kind\" >> '" + dockerLog + "'\n" +
		"exec \"$@\"\n"
	if err := os.WriteFile(filepath.Join(f.bin, "docker"), []byte(docker), 0o755); err != nil {
		t.Fatal(err)
	}
	host := NewSessionHost(SessionHostConfig{GatewayConfig: GatewayConfig{
		ContainerResolver: func() (string, error) { return "devcontainer-1", nil },
	}})
	t.Cleanup(host.Stop)
	if err := host.ensureAgentInstalled(context.Background(), getAgentCommandInfo("claude-code", "oauth-token")); err != nil {
		t.Fatalf("unpatchable adapter blocked devcontainer start: %v", err)
	}
	f.assertNoNpm(t)
	calls, err := os.ReadFile(dockerLog)
	if err != nil {
		t.Fatal(err)
	}
	if got := string(calls); got != "devcontainer-1 default check\ndevcontainer-1 root patch\n" {
		t.Fatalf("docker exec calls = %q, want the installed check then the patch as root", got)
	}
}
