package acp

import (
	"crypto/sha256"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

const pinnedUV = "4d8fa56e00f16b66feecacbd943773c61d61ab768b13856de350d86fd8740e2f"

// uvInstallFixture runs an agent's real install command under /bin/sh. Only the system's name, the
// download and the package managers are stand-ins.
type uvInstallFixture struct{ root, tools, home string }

func newUVInstallFixture(t *testing.T, system string) uvInstallFixture {
	t.Helper()
	root := t.TempDir()
	f := uvInstallFixture{root: root, tools: filepath.Join(root, "tools"), home: filepath.Join(root, "agents")}
	site := filepath.Join(f.home, "share/uv/tools/acp-amp/lib/python3.12/site-packages")
	for _, dir := range []string{f.tools, filepath.Join(site, "acp_amp/driver"), filepath.Join(site, "amp_sdk"), filepath.Join(f.home, "share/uv/tools/acp-amp/bin")} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	python, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 is needed to run the patch")
	}
	if err := os.Symlink(python, filepath.Join(f.home, "share/uv/tools/acp-amp/bin/python")); err != nil {
		t.Fatal(err)
	}
	// The lines of acp-amp 0.1.3 and amp-sdk 0.1.2 that the patch looks for.
	writeOpenCodeFixtureFile(t, filepath.Join(site, "acp_amp/driver/python_sdk.py"), []byte(`            yield {"message": str(exc)}
        if mcp_config:
            base["mcp_config"] = mcp_config
            base["mcpConfig"] = mcp_config
`), 0o644)
	writeOpenCodeFixtureFile(t, filepath.Join(site, "amp_sdk/types.py"),
		[]byte(`    visibility: Optional[Literal["private", "public", "workspace", "group"]] = "workspace"`+"\n"), 0o644)
	for name, script := range map[string]string{
		"uname":  "echo " + system,
		"curl":   `printf '%s\n' "$@" > "$PROBE/curl"; while [ "$1" != -o ]; do shift; done; cp "$PROBE/installer" "$2"`,
		"uv":     `printf '%s\n' "$UV_TOOL_BIN_DIR" "$UV_TOOL_DIR" "$UV_PYTHON_INSTALL_DIR" "$*" > "$PROBE/uv"`,
		"npm":    `echo "$*" > "$PROBE/npm"`,
		"shasum": `echo shasum >> "$PROBE/shasum"; shift 2; exec ` + mustLookPath(t, "sha256sum") + ` "$@"`,
	} {
		writeOpenCodeFixtureFile(t, filepath.Join(f.tools, name), []byte("#!/bin/sh\n"+script+"\n"), 0o755)
	}
	writeOpenCodeFixtureFile(t, filepath.Join(root, "installer"), []byte(`echo "$UV_INSTALL_DIR $UV_NO_MODIFY_PATH" > "$PROBE/installed"`), 0o644)
	return f
}

func mustLookPath(t *testing.T, name string) string {
	t.Helper()
	path, err := exec.LookPath(name)
	if err != nil {
		t.Skipf("%s is needed", name)
	}
	return path
}

func (f uvInstallFixture) run(t *testing.T, agentType string, env ...string) (string, error) {
	t.Helper()
	installer := f.read(t, "installer")
	script := strings.Replace(getAgentCommandInfo(agentType, "api-key").installCmd, pinnedUV, fmt.Sprintf("%x", sha256.Sum256([]byte(installer))), 1)
	cmd := exec.Command(localShellPath, "-c", script)
	cmd.Env = append([]string{"PATH=" + f.tools + ":" + os.Getenv("PATH"), "PROBE=" + f.root, "TMPDIR=" + f.root}, env...)
	out, err := cmd.CombinedOutput()
	return string(out), err
}

func (f uvInstallFixture) read(t *testing.T, name string) string {
	t.Helper()
	content, err := os.ReadFile(filepath.Join(f.root, name))
	if err != nil {
		t.Fatal(err)
	}
	return string(content)
}

func TestPythonAgentsInstallWhereTheyMayWrite(t *testing.T) {
	for _, system := range []string{"Linux", "Darwin"} {
		for agentType, spec := range map[string]string{"mistral-vibe": "tool install mistral-vibe==2.25.8 --python 3.12", "amp": "tool install acp-amp==0.1.3 "} {
			t.Run(system+" "+agentType, func(t *testing.T) {
				f := newUVInstallFixture(t, system)
				if out, err := f.run(t, agentType, "SAM_AGENT_HOME="+f.home); err != nil {
					t.Fatalf("%v: %s", err, out)
				}
				bin := filepath.Join(f.home, "bin")
				if got := f.read(t, "installed"); got != bin+" 1\n" {
					t.Errorf("uv went to %q", got)
				}
				want := bin + "\n" + f.home + "/share/uv/tools\n" + f.home + "/share/uv/python\n" + spec
				if got := f.read(t, "uv"); !strings.HasPrefix(got, want) {
					t.Errorf("uv was run as\n%s\nwant\n%s", got, want)
				}
				if got := f.read(t, "curl"); !strings.Contains(got, "=https\n") || !strings.Contains(got, "https://astral.sh/uv/0.13.8/install.sh\n") {
					t.Errorf("downloaded with %s", got)
				}
				// A Mac has no sha256sum.
				if _, err := os.Stat(filepath.Join(f.root, "shasum")); (err == nil) != (system == "Darwin") {
					t.Errorf("shasum on %s: %v", system, err)
				}
				if agentType != "amp" {
					return
				}
				if got := f.read(t, "npm"); got != "install -g "+ampCLIInstallPackage+"\n" {
					t.Errorf("npm %s", got)
				}
				site := "agents/share/uv/tools/acp-amp/lib/python3.12/site-packages/"
				driver, types := f.read(t, site+"acp_amp/driver/python_sdk.py"), f.read(t, site+"amp_sdk/types.py")
				if !strings.Contains(driver, "MCPConfig(servers=cleaned)") || !strings.Contains(driver, `" stderr: " + exc.stderr`) || !strings.Contains(types, `= "private"`) {
					t.Errorf("acp-amp is not corrected:\n%s\n%s", driver, types)
				}
			})
		}
	}
}

// Cloud machines install as root in a devcontainer, and keep the folders they always had.
func TestPythonAgentsKeepTheirFoldersInADevcontainer(t *testing.T) {
	f := newUVInstallFixture(t, "Linux")
	if out, err := f.run(t, "mistral-vibe"); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	if got := f.read(t, "installed"); got != "/usr/local/bin 1\n" {
		t.Errorf("uv went to %q", got)
	}
	if got := f.read(t, "uv"); !strings.HasPrefix(got, "/usr/local/bin\n/opt/uv-tools\n/opt/uv-python\ntool install mistral-vibe==2.25.8 ") {
		t.Errorf("uv was run as %s", got)
	}
}

func TestAChangedUVInstallerDoesNotRun(t *testing.T) {
	f := newUVInstallFixture(t, "Linux")
	cmd := exec.Command(localShellPath, "-c", getAgentCommandInfo("amp", "api-key").installCmd)
	cmd.Env = []string{"PATH=" + f.tools + ":" + os.Getenv("PATH"), "PROBE=" + f.root, "SAM_AGENT_HOME=" + f.home}
	if out, err := cmd.CombinedOutput(); err == nil {
		t.Fatalf("it was accepted: %s", out)
	}
	for _, name := range []string{"installed", "uv", "npm"} {
		if _, err := os.Stat(filepath.Join(f.root, name)); err == nil {
			t.Errorf("%s ran", name)
		}
	}
}

func TestUVIsTheOneOfTheInstantImage(t *testing.T) {
	image, err := os.ReadFile("../../../../apps/api/Dockerfile.vm-agent-container")
	if err != nil {
		t.Fatal(err)
	}
	release := regexp.MustCompile(`https://astral\.sh/uv/[0-9.]+/install\.sh`)
	if got, want := release.FindString(uvInstallScript), release.FindString(string(image)); got != want || got == "" {
		t.Errorf("uv %q, the image has %q", got, want)
	}
	if !strings.Contains(uvInstallScript, pinnedUV) || !strings.Contains(string(image), pinnedUV) {
		t.Error("the digests differ")
	}
	patch, err := os.ReadFile("../../../../apps/api/container-entrypoints/patch-acp-amp.py")
	if err != nil || string(patch) != ampPatchScript {
		t.Errorf("the image has another Amp patch (%v): copy the file", err)
	}
}
