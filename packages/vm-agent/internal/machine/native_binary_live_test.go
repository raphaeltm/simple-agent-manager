//go:build integration

package machine

import (
	"errors"
	"os"
	"path/filepath"
	"strings"

	"github.com/opencontainers/selinux/go-selinux"
	"github.com/workspace/vm-agent/internal/sysinfo"
)

// Run as part of TestContainersOnRealDocker on an unregistered disposable
// enforcing host. A successful container alone does not prove init can execute
// the native binary, which was the gap in the previous Fedora acceptance test.
func (p *containerProof) checkNativeSystemdExecution() {
	if !p.l.(containerLauncher).selinux {
		return
	}
	t, ctx, l := p.t, p.ctx, p.layout
	expected, err := nativePolicyContext(ctx, l.Binary(), output)
	if err != nil {
		t.Fatal(err)
	}
	actual, err := selinux.LfileLabel(l.Binary())
	if err != nil || actual != expected {
		t.Fatalf("native executable differs from installed raw policy: %v", err)
	}
	if copy, err := os.Stat(l.containerBinary()); err == nil {
		native, err := os.Stat(l.Binary())
		if err != nil || os.SameFile(native, copy) {
			t.Fatal("native and container executable share an inode")
		}
	}
	if answer, err := p.nativeSystemdVersion(l.Binary()); err != nil || strings.TrimSpace(answer) != sysinfo.Version {
		t.Fatalf("native systemd machine-version execution failed: %v", err)
	}
	t.Log("native systemd execution passed; native label matches installed policy; container inode remains separate")
}

func (p *containerProof) nativeSystemdVersion(path string) (string, error) {
	return output(p.ctx, "systemd-run", "--quiet", "--wait", "--pipe", "--collect",
		"--unit", "sam-native-exec-"+filepath.Base(p.layout.Root), "--property=Type=exec",
		"--property=NoNewPrivileges=yes", "--", path, "machine", "version")
}

func (p *containerProof) checkNativeUpgradeRollback() {
	if !p.l.(containerLauncher).selinux {
		return
	}
	t, l := p.t, p.layout
	next := l.Binary() + ".next"
	if err := copyExecutable(l.Binary(), next, nil); err != nil {
		t.Fatal(err)
	}
	if err := l.replaceBinary(next, "native-label-proof"); err != nil {
		t.Fatal(err)
	}
	p.checkNativeSystemdExecution()
	// Recreate the actual old-release failure on SAM's disposable fallback only.
	// Use Docker's real shared-file label, never a hardcoded policy type.
	shared, err := selinux.LfileLabel(l.containerBinary())
	if err != nil || shared == "" {
		t.Fatalf("container label unavailable: %v", err)
	}
	if err := selinux.LsetFileLabel(l.previousBinary(), shared); err != nil {
		t.Fatal(err)
	}
	p.checkPoisonedSystemdDenial(l.previousBinary())
	if err := l.undoUpdate("native label proof"); !errors.Is(err, errUpdated) {
		t.Fatal(err)
	}
	p.checkNativeSystemdExecution()
	t.Log("upgrade and poisoned fallback rollback passed native systemd execution; denial control observed before repair")
}

func (p *containerProof) checkPoisonedSystemdDenial(path string) {
	unit := "sam-native-denial-" + filepath.Base(p.layout.Root)
	defer func() {
		if err := command(p.ctx, "systemctl", "reset-failed", unit); err != nil {
			p.t.Error(err)
		}
	}()
	_, err := output(p.ctx, "systemd-run", "--quiet", "--wait", "--pipe", "--unit", unit,
		"--property=Type=exec", "--property=NoNewPrivileges=yes", "--", path, "machine", "version")
	if err == nil {
		p.t.Fatal("negative control unexpectedly executed poisoned fallback")
	}
	status, inspectErr := output(p.ctx, "systemctl", "show", "--property=ExecMainStatus", "--value", unit)
	if inspectErr != nil || status != "203" {
		p.t.Fatalf("negative control did not observe actual 203/EXEC: %q %v", status, inspectErr)
	}
}
