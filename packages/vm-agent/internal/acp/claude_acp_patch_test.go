package acp

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

type claudePatchFixture struct {
	bin, root, pkg string
}

// newClaudePatchFixture stubs npm only: `npm root -g` prints a temp global root
// and `npm install -g` copies stockDir there, as a real global install would.
func newClaudePatchFixture(t *testing.T, stockDir string) claudePatchFixture {
	t.Helper()
	dir := t.TempDir()
	f := claudePatchFixture{bin: filepath.Join(dir, "bin"), root: filepath.Join(dir, "lib", "node_modules")}
	f.pkg = filepath.Join(f.root, "@agentclientprotocol", "claude-agent-acp")
	for _, d := range []string{f.bin, filepath.Join(f.pkg, "dist")} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	npm := "#!/bin/sh\nif [ \"$1\" = root ]; then printf '%s\\n' '" + f.root + "'; exit 0; fi\n"
	if stockDir != "" {
		npm += "rm -rf '" + f.pkg + "' && cp -R '" + stockDir + "' '" + f.pkg + "'\n"
	}
	if err := os.WriteFile(filepath.Join(f.bin, "npm"), []byte(npm), 0o755); err != nil {
		t.Fatal(err)
	}
	adapter := "#!/bin/sh\nnode '" + filepath.Join(f.pkg, "dist", "index.js") + "' \"$@\"\n"
	if err := os.WriteFile(filepath.Join(f.bin, "claude-agent-acp"), []byte(adapter), 0o755); err != nil {
		t.Fatal(err)
	}
	return f
}

func (f claudePatchFixture) run(t *testing.T, script string) ([]byte, error) {
	t.Helper()
	cmd := exec.Command(localShellPath, "-c", script)
	cmd.Env = append(os.Environ(), "PATH="+f.bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	return cmd.CombinedOutput()
}

// Anything other than stock 0.102.0 or the patched result is refused and left
// untouched: a different upstream build must never be steered as if patched.
func TestClaudeACPPatchRefusesUnknownAdapter(t *testing.T) {
	f := newClaudePatchFixture(t, "")
	agent := filepath.Join(f.pkg, "dist", "acp-agent.js")
	manifest := filepath.Join(f.pkg, "package.json")
	agentSrc := "const STEER_PRIORITY_NOW = \"now\";\n// another build\n"
	manifestSrc := "{\n  \"version\": \"0.102.0\",\n}\n"
	if err := os.WriteFile(agent, []byte(agentSrc), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(manifest, []byte(manifestSrc), 0o644); err != nil {
		t.Fatal(err)
	}
	out, err := f.run(t, claudeACPPatchScript)
	if err == nil || !strings.Contains(string(out), "not stock 0.102.0") {
		t.Fatalf("unknown adapter accepted: err=%v %s", err, out)
	}
	if got, _ := os.ReadFile(agent); string(got) != agentSrc {
		t.Fatalf("unknown adapter modified: %s", got)
	}
	if got, _ := os.ReadFile(manifest); string(got) != manifestSrc {
		t.Fatalf("unknown manifest modified: %s", got)
	}
	// On a VM the install still succeeds, so Claude Code starts on the unpatched
	// adapter; it keeps its own version, so the steering gate keeps it queued.
	out, err = f.run(t, claudeCodeInstallCommand)
	if err != nil || !strings.Contains(string(out), "steering stays off") {
		t.Fatalf("failed patch broke the install: err=%v %s", err, out)
	}
	if got, _ := os.ReadFile(manifest); string(got) != manifestSrc {
		t.Fatalf("unknown manifest modified by install: %s", got)
	}
}

// Drives the real Claude install command (npm stubbed to copy the real stock
// 0.102.0 package) and the real installed check. Set SAM_CLAUDE_ACP_STOCK_PACKAGE
// to an unmodified `npm install @agentclientprotocol/claude-agent-acp@0.102.0`
// package directory.
func TestClaudeACPInstallPatchesStockAdapter(t *testing.T) {
	stock := os.Getenv("SAM_CLAUDE_ACP_STOCK_PACKAGE")
	if stock == "" {
		t.Skip("set SAM_CLAUDE_ACP_STOCK_PACKAGE to the stock claude-agent-acp 0.102.0 package directory")
	}
	f := newClaudePatchFixture(t, stock)
	install := func() {
		t.Helper()
		if out, err := f.run(t, claudeCodeInstallCommand); err != nil {
			t.Fatalf("install: %v %s", err, out)
		}
		// The node_modules beside the stock package resolve the adapter's imports.
		if err := os.Symlink(filepath.Join(stock, "..", ".."), filepath.Join(f.pkg, "node_modules")); err != nil {
			t.Fatal(err)
		}
	}
	version := func() string {
		out, err := f.run(t, "claude-agent-acp --version")
		if err != nil {
			t.Fatalf("version: %v %s", err, out)
		}
		return strings.TrimSpace(string(out))
	}
	install()
	if got := version(); got != claudeACPSteerSafeVersion {
		t.Fatalf("installed version = %q, want %q", got, claudeACPSteerSafeVersion)
	}
	agent, _ := os.ReadFile(filepath.Join(f.pkg, "dist", "acp-agent.js"))
	if !strings.Contains(string(agent), "const STEER_PRIORITY_NOW = \"next\";\n") {
		t.Fatal("installed adapter still steers at priority now")
	}
	// Patching an already-patched install is a no-op, and a reinstall over it
	// (what a failed companion-CLI check triggers) is patched again.
	if out, err := f.run(t, claudeACPPatchScript); err != nil {
		t.Fatalf("re-patch: %v %s", err, out)
	}
	install()
	if got := version(); got != claudeACPSteerSafeVersion {
		t.Fatalf("reinstalled version = %q", got)
	}
}
