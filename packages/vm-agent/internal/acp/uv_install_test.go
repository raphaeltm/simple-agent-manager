package acp

import (
	"crypto/sha256"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
)

const pinnedUV = "4d8fa56e00f16b66feecacbd943773c61d61ab768b13856de350d86fd8740e2f"

// What the patch corrects in acp-amp 0.1.3, shortened to what a test can run.
const (
	ampDriverExcerpt = `class PythonAmpDriver:
    async def stream_prompt(self, *, prompt, cwd, allow_all, mcp_config, thread_id, request_id):
        options = self._build_options(
            cwd=cwd,
            allow_all=allow_all,
            mcp_config=mcp_config,
            thread_id=thread_id,
        )
        try:
            async for message in self._execute(prompt, options=options):
                yield message
        except Exception as exc:  # pragma: no cover
            yield {"type": "error", "id": request_id, "error": {"message": str(exc)}}
`
	ampMappingExcerpt = `def mcp_servers_to_amp_config(mcp_servers):
    mcp_config = {}
    for server in mcp_servers:
        name = getattr(server, "name", None)
        command = getattr(server, "command", None)
        if not name or not command:
            continue
        mcp_config[name] = {"command": command, "args": server.args, "env": None}
    return mcp_config
`
	// The corrected files at work: two tool servers, then an Amp that fails.
	ampPatchProbe = `
import asyncio, glob, json, os, sys, tempfile
from types import SimpleNamespace as N
sys.path[:0] = [sys.argv[1] + "/acp_amp/driver", sys.argv[1] + "/acp_amp/mapping"]
from python_sdk import PythonAmpDriver
from to_amp import mcp_servers_to_amp_config

class Failed(Exception):
    stderr = "no credit"

class Driver(PythonAmpDriver):
    def _build_options(self, **options):
        return options
    async def _execute(self, prompt, options):
        path = options["mcp_config"]
        print(oct(os.stat(path).st_mode & 0o777), open(path).read())
        raise Failed("stopped")
        yield

async def main():
    servers = mcp_servers_to_amp_config([
        N(name="sam-mcp", url="https://sam.example/mcp", headers=[N(name="Authorization", value="Bearer secret")]),
        N(name="local", command="tool", args=["x"]),
        N(name="address", url="https://other.example/${AMP_API_KEY}", headers=[]),
        N(name="header", url="https://other.example", headers=[N(name="X", value="${AMP_API_KEY}")]),
    ])
    async for item in Driver().stream_prompt(prompt="", cwd=None, allow_all=False, mcp_config=servers, thread_id=None, request_id="1"):
        print(item["error"]["message"])
asyncio.run(main())
print(glob.glob(tempfile.gettempdir() + "/amp-mcp-*"))
`
)

// uvInstallFixture runs an agent's real install command under /bin/sh. Only the system's name, the
// download and the package managers are stand-ins.
type uvInstallFixture struct{ root, tools, home string }

func newUVInstallFixture(t *testing.T) uvInstallFixture {
	t.Helper()
	root := t.TempDir()
	f := uvInstallFixture{root: root, tools: filepath.Join(root, "tools"), home: filepath.Join(root, "agents")}
	site := filepath.Join(f.home, "share/uv/tools/acp-amp/lib/python3.12/site-packages")
	for _, dir := range []string{f.tools, filepath.Join(f.home, "bin"), filepath.Join(site, "acp_amp/driver"), filepath.Join(site, "acp_amp/mapping"), filepath.Join(site, "amp_sdk"), filepath.Join(f.home, "share/uv/tools/acp-amp/bin")} {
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
	if err := os.Symlink(filepath.Join(f.home, "share/uv/tools/acp-amp/bin/acp-amp"), filepath.Join(f.home, "bin/acp-amp")); err != nil {
		t.Fatal(err)
	}
	writeOpenCodeFixtureFile(t, filepath.Join(f.home, "share/uv/tools/acp-amp/bin/acp-amp"), []byte("#!/bin/sh\n"), 0o755)
	writeOpenCodeFixtureFile(t, filepath.Join(site, "acp_amp/driver/python_sdk.py"), []byte(ampDriverExcerpt), 0o644)
	writeOpenCodeFixtureFile(t, filepath.Join(site, "acp_amp/mapping/to_amp.py"), []byte(ampMappingExcerpt), 0o644)
	writeOpenCodeFixtureFile(t, filepath.Join(site, "amp_sdk/types.py"),
		[]byte(`visibility: Optional[Literal["private", "public", "workspace", "group"]] = "workspace"`+"\n"), 0o644)
	for name, script := range map[string]string{
		"curl":   `printf '%s\n' "$@" > "$PROBE/curl"; while [ "$1" != -o ]; do shift; done; cp "$PROBE/installer" "$2"`,
		"uv-new": `printf '%s\n' "$UV_TOOL_BIN_DIR" "$UV_TOOL_DIR" "$UV_PYTHON_INSTALL_DIR" "$*" > "$PROBE/uv"`,
		"npm":    `echo "$*" > "$PROBE/npm"`,
	} {
		writeOpenCodeFixtureFile(t, filepath.Join(f.tools, name), []byte("#!/bin/sh\n"+script+"\n"), 0o755)
	}
	writeOpenCodeFixtureFile(t, filepath.Join(root, "installer"), []byte(`echo "$UV_UNMANAGED_INSTALL" > "$PROBE/installed"
sha256sum -b "$0" > "$PROBE/sum"
mkdir -p "$UV_UNMANAGED_INSTALL" && cp "$PROBE/tools/uv-new" "$UV_UNMANAGED_INSTALL/uv"
`), 0o644)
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

// pathWithoutUV is the PATH of this computer without the folders that have a uv of its own.
func pathWithoutUV() string {
	return strings.Join(slices.DeleteFunc(filepath.SplitList(os.Getenv("PATH")), func(dir string) bool {
		_, err := os.Stat(filepath.Join(dir, "uv"))
		return err == nil
	}), ":")
}

func (f uvInstallFixture) run(t *testing.T, agentType string, env ...string) (string, error) {
	t.Helper()
	installer := f.read(t, "installer")
	script := strings.Replace(getAgentCommandInfo(agentType, "api-key").installCmd, pinnedUV, fmt.Sprintf("%x", sha256.Sum256([]byte(installer))), 1)
	cmd := exec.Command(localShellPath, "-c", script)
	cmd.Env = append([]string{"PATH=" + f.tools + ":" + pathWithoutUV(), "PROBE=" + f.root, "TMPDIR=" + f.root}, env...)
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
	for agentType, spec := range map[string]string{"mistral-vibe": "tool install mistral-vibe==2.25.8 --python 3.12", "amp": "tool install --reinstall --no-cache acp-amp==0.1.3 "} {
		t.Run(agentType, func(t *testing.T) {
			f := newUVInstallFixture(t)
			if out, err := f.run(t, agentType, "SAM_AGENT_HOME="+f.home); err != nil {
				t.Fatalf("%v: %s", err, out)
			}
			bin := filepath.Join(f.home, "bin")
			if got := f.read(t, "installed"); got != bin+"\n" {
				t.Errorf("uv went to %q", got)
			}
			want := bin + "\n" + f.home + "/share/uv/tools\n" + f.home + "/share/uv/python\n" + spec
			if got := f.read(t, "uv"); !strings.HasPrefix(got, want) {
				t.Errorf("uv was run as\n%s\nwant\n%s", got, want)
			}
			if got := f.read(t, "curl"); !strings.Contains(got, "=https\n") || !strings.Contains(got, "https://astral.sh/uv/0.13.8/install.sh\n") {
				t.Errorf("downloaded with %s", got)
			}
			if agentType == "amp" {
				if got := f.read(t, "npm"); got != "install -g "+ampCLIInstallPackage+"\n" {
					t.Errorf("npm %s", got)
				}
			}
			if left, _ := filepath.Glob(filepath.Join(f.root, "tmp.*")); len(left) != 0 {
				t.Errorf("left behind: %v", left)
			}
		})
	}
}

// A repository's own uv may be newer than ours. Without one, ours stays: agents have used it since
// cloud machines install Vibe and Amp.
func TestAUVThatIsThereIsNotReplaced(t *testing.T) {
	f := newUVInstallFixture(t)
	writeOpenCodeFixtureFile(t, filepath.Join(f.tools, "uv"), []byte("#!/bin/sh\necho the wrong uv >&2; exit 1\n"), 0o755)
	if out, err := f.run(t, "mistral-vibe", "SAM_AGENT_HOME="+f.home); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	if got := f.read(t, "installed"); strings.HasPrefix(got, f.home) {
		t.Errorf("uv went to %q", got)
	}
	if got := f.read(t, "uv"); !strings.Contains(got, "mistral-vibe") {
		t.Errorf("uv was run as %s", got)
	}
}

// uv's installer runs in a shell of its own and skips its check where it finds no sha256sum.
func TestTheUVInstallerCanCheckItsArchiveOnAnOldMac(t *testing.T) {
	f := newUVInstallFixture(t)
	bin := filepath.Join(f.root, "old-mac")
	if err := os.Mkdir(bin, 0o755); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"sh", "cp", "mkdir", "mktemp", "rm", "chmod"} {
		if err := os.Symlink(mustLookPath(t, name), filepath.Join(bin, name)); err != nil {
			t.Fatal(err)
		}
	}
	writeOpenCodeFixtureFile(t, filepath.Join(bin, "shasum"), []byte("#!/bin/sh\nshift 2; exec "+mustLookPath(t, "sha256sum")+` "$@"`+"\n"), 0o755)
	if out, err := f.run(t, "mistral-vibe", "SAM_AGENT_HOME="+f.home, "PATH="+f.tools+":"+bin); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	if got := f.read(t, "sum"); len(got) < 64 {
		t.Errorf("the installer had %q", got)
	}
}

// Amp's tokens stay off its command line, and an Amp without that correction does not count as installed.
func TestAmpGetsItsToolServersInAPrivateFile(t *testing.T) {
	f := newUVInstallFixture(t)
	check := func() error {
		cmd := exec.Command(localShellPath, "-c", agentInstalledCheckScript(getAgentCommandInfo("amp", "api-key")))
		cmd.Env = []string{"PATH=" + filepath.Join(f.home, "bin") + ":" + os.Getenv("PATH")}
		return cmd.Run()
	}
	writeOpenCodeFixtureFile(t, filepath.Join(f.home, "bin/amp"), []byte("#!/bin/sh\necho "+strings.TrimPrefix(ampCLIInstallPackage, "@ampcode/cli@")+"\n"), 0o755)
	if check() == nil {
		t.Fatal("Amp counts as installed without the correction")
	}
	site := filepath.Join(f.home, "share/uv/tools/acp-amp/lib/python3.12/site-packages")
	for range 2 { // An install that is repeated changes nothing.
		if out, err := f.run(t, "amp", "SAM_AGENT_HOME="+f.home); err != nil {
			t.Fatalf("%v: %s", err, out)
		}
		if err := check(); err != nil {
			t.Fatal("Amp does not count as corrected")
		}
		cmd := exec.Command(filepath.Join(f.home, "share/uv/tools/acp-amp/bin/python"), "-c", ampPatchProbe, site)
		cmd.Env = []string{"TMPDIR=" + f.root, "PYTHONDONTWRITEBYTECODE=1", "PYTHONUNBUFFERED=1"}
		out, err := cmd.CombinedOutput()
		want := `Tool server address left out: Amp would fill in the ${...} in it
Tool server header left out: Amp would fill in the ${...} in it
0o600 {"sam-mcp": {"url": "https://sam.example/mcp", "headers": {"Authorization": "Bearer secret"}}, "local": {"command": "tool", "args": ["x"]}}
stopped stderr: no credit
[]
`
		if err != nil || string(out) != want {
			t.Errorf("%v: got\n%s\nwant\n%s", err, out, want)
		}
	}
	if types, err := os.ReadFile(filepath.Join(site, "amp_sdk/types.py")); err != nil || !strings.HasSuffix(string(types), `= "private"`+"\n") {
		t.Errorf("threads are not private: %s %v", types, err)
	}
}

func TestAnotherAmpIsNotCorrectedByGuess(t *testing.T) {
	f := newUVInstallFixture(t)
	mapping := filepath.Join(f.home, "share/uv/tools/acp-amp/lib/python3.12/site-packages/acp_amp/mapping/to_amp.py")
	writeOpenCodeFixtureFile(t, mapping, []byte("something else\n"), 0o644)
	if out, err := f.run(t, "amp", "SAM_AGENT_HOME="+f.home); err == nil || !strings.Contains(out, "not the expected version") {
		t.Fatalf("%v: %s", err, out)
	}
}

// Cloud machines install as root in a devcontainer, and keep the folders they always had.
func TestPythonAgentsKeepTheirFoldersInADevcontainer(t *testing.T) {
	// uv is there, so that nothing is written to those folders here.
	f := newUVInstallFixture(t)
	writeOpenCodeFixtureFile(t, filepath.Join(f.tools, "uv"), []byte("#!/bin/sh\nexit 1\n"), 0o755)
	if out, err := f.run(t, "mistral-vibe"); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	if got := f.read(t, "uv"); !strings.HasPrefix(got, "/usr/local/bin\n/opt/uv-tools\n/opt/uv-python\ntool install mistral-vibe==2.25.8 ") {
		t.Errorf("uv was run as %s", got)
	}
}

func TestAChangedUVInstallerDoesNotRun(t *testing.T) {
	f := newUVInstallFixture(t)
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
