//go:build integration

package machine

import (
	"errors"
	"os"
	"os/exec"
	"strings"

	"github.com/opencontainers/selinux/go-selinux"
)

// UID 1000 owns this disposable file and could write it through a writable mount. The exact
// EROFS check distinguishes the shared read-only bind from a root-owned-directory DAC refusal.
func (p *containerProof) checkSharedReadOnlyMount() {
	if !p.l.(containerLauncher).selinux {
		return
	}
	file, err := os.CreateTemp(p.layout.Node(), "sam-readonly-proof-")
	if err != nil {
		p.t.Fatal(err)
	}
	path := file.Name()
	defer os.Remove(path)
	const content = "sam-readonly-positive\n"
	_, writeErr := file.WriteString(content)
	if err := errors.Join(writeErr, file.Close(), os.Chown(path, 1000, 1000), os.Chmod(path, 0o600)); err != nil {
		p.t.Fatal(err)
	}
	label, err := selinux.LfileLabel(p.layout.Node())
	if err != nil {
		p.t.Fatal(err)
	}
	if err := selinux.SetFileLabel(path, label); err != nil {
		p.t.Fatal(err)
	}
	actual, err := selinux.LfileLabel(path)
	parsed, parseErr := selinux.NewContext(actual)
	if err != nil || parseErr != nil || parsed["type"] != "container_file_t" || parsed["level"] != "s0" {
		p.t.Fatal("read-only control did not retain the shared file label")
	}
	const script = `import pathlib,sys
p=pathlib.Path(sys.argv[1])
if p.read_text()!='sam-readonly-positive\n': sys.exit(2)
print('own read=OK',flush=True)
try:
 p.write_text('must not change')
except OSError as error:
 print('write errno='+str(error.errno),flush=True)
 sys.exit(error.errno)
sys.exit(2)
`
	for _, id := range []string{"LIVE1", "LIVE2"} {
		bytes, err := exec.CommandContext(p.ctx, "docker", "exec", slotContainer(id), "python3", "-c", script, path).CombinedOutput()
		var exit *exec.ExitError
		if !errors.As(err, &exit) || exit.ExitCode() != 30 || strings.TrimSpace(string(bytes)) != "own read=OK\nwrite errno=30" {
			p.t.Fatal("shared mount did not prove an own read and actual EROFS write refusal")
		}
		after, err := os.ReadFile(path)
		if err != nil || string(after) != content {
			p.t.Fatal("shared read-only control's host content changed")
		}
	}
	p.t.Log("both workspaces read a UID-1000-owned control; writes return EROFS and its host content is unchanged")
}
