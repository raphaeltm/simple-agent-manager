//go:build integration

package machine

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/opencontainers/selinux/go-selinux"
)

func liveProcFile(t *testing.T, pid int, name string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("/proc", strconv.Itoa(pid), name))
	if err != nil {
		t.Fatal(err)
	}
	return strings.Trim(string(b), "\x00 \t\r\n")
}

func liveNamespace(t *testing.T, pid int, name string) string {
	t.Helper()
	value, err := os.Readlink(filepath.Join("/proc", strconv.Itoa(pid), "ns", name))
	if err != nil {
		t.Fatal(err)
	}
	return value
}

func livePID(t *testing.T, value string) int {
	t.Helper()
	pid, err := strconv.Atoi(strings.TrimSpace(value))
	if err != nil || pid <= 0 {
		t.Fatal("invalid live container PID")
	}
	return pid
}

func assertLiveRootlessCredentials(t *testing.T, ctx context.Context, id, level string) {
	t.Helper()
	waitLiveRootlessDaemon(t, ctx, id)
	answer, err := output(ctx, "docker", "inspect", "--format", "{{.State.Pid}}", innerDocker(id))
	if err != nil {
		t.Fatal(err)
	}
	pid := livePID(t, answer)
	assertLiveRootlessHelper(t, pid, level)
	assertLiveRootlessDaemons(t, ctx, id, pid, level)
	t.Log("rootless helper: UID 1000; initial effective/permitted/inherited/ambient caps zero; bounding SETUID/GID only; child maps exclude host root")
}

func waitLiveRootlessDaemon(t *testing.T, ctx context.Context, id string) {
	t.Helper()
	eventually(t, "rootless daemon answers before checking its credentials", func() bool {
		probe, cancel := context.WithTimeout(ctx, containerQueryTimeout)
		defer cancel()
		version, err := output(probe, "docker", "exec", innerDocker(id), "docker", "--host", innerDockerHost(slotInside), "version", "--format", "{{.Server.Version}}")
		return err == nil && version != ""
	})
}

func assertLiveRootlessHelper(t *testing.T, pid int, level string) {
	t.Helper()
	hostUserNS := liveNamespace(t, os.Getpid(), "user")
	if liveNamespace(t, pid, "user") != hostUserNS || liveNamespace(t, pid, "pid") == liveNamespace(t, os.Getpid(), "pid") {
		t.Fatal("rootless helper lost its initial user namespace or private PID namespace")
	}
	for _, mapping := range []string{"uid_map", "gid_map"} {
		if liveProcFile(t, pid, mapping) != liveProcFile(t, os.Getpid(), mapping) {
			t.Fatal("initial helper identity map changed")
		}
	}
	assertLiveRootlessHelperCapabilities(t, pid)
	actual, err := selinux.NewContext(liveProcFile(t, pid, "attr/current"))
	if err != nil || actual["type"] != "container_userns_t" || actual["level"] != level {
		t.Fatal("kernel helper label differs from the intended private type")
	}
}

func liveProcessStatus(t *testing.T, pid int) map[string][]string {
	t.Helper()
	status := map[string][]string{}
	for _, line := range strings.Split(liveProcFile(t, pid, "status"), "\n") {
		fields := strings.Fields(line)
		if len(fields) > 1 {
			status[fields[0]] = fields[1:]
		}
	}
	return status
}

func assertLiveRootlessHelperCapabilities(t *testing.T, pid int) {
	t.Helper()
	status := liveProcessStatus(t, pid)
	if strings.Join(status["Uid:"], " ") != "1000 1000 1000 1000" {
		t.Fatal("rootless helper no longer runs as UID 1000")
	}
	for _, field := range []string{"CapEff:", "CapPrm:", "CapInh:", "CapAmb:", "CapBnd:"} {
		fields := status[field]
		if len(fields) != 1 {
			t.Fatalf("missing helper %s", field)
		}
		value, err := strconv.ParseUint(fields[0], 16, 64)
		expected := uint64(0)
		if field == "CapBnd:" {
			expected = 0xc0
		} // SETUID and SETGID, never host SYS_ADMIN/PTRACE/RAWIO.
		if err != nil || value != expected {
			t.Fatalf("initial helper %s exceeds its kernel bound", field)
		}
	}
}

func assertLiveRootlessDaemons(t *testing.T, ctx context.Context, id string, pid int, level string) {
	t.Helper()
	processes, err := output(ctx, "docker", "top", innerDocker(id), "-eo", "pid,comm")
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, line := range strings.Split(processes, "\n") {
		fields := strings.Fields(line)
		if len(fields) != 2 || fields[1] != "dockerd" {
			continue
		}
		found = true
		child := livePID(t, fields[0])
		assertLiveRootlessDaemon(t, child, pid, level)
	}
	if !found {
		t.Fatal("control never observed the rootless daemon")
	}
}

func assertLiveRootlessDaemon(t *testing.T, child, helper int, level string) {
	t.Helper()
	hostUserNS := liveNamespace(t, os.Getpid(), "user")
	if liveNamespace(t, child, "user") == hostUserNS || liveNamespace(t, child, "pid") != liveNamespace(t, helper, "pid") {
		t.Fatal("inner daemon capabilities escaped its mapped user/PID namespaces")
	}
	childLabel, labelErr := selinux.NewContext(liveProcFile(t, child, "attr/current"))
	if labelErr != nil || childLabel["type"] != "container_userns_t" || childLabel["level"] != level {
		t.Fatal("rootless daemon changed its kernel type or private categories")
	}
	for _, mapping := range []string{"uid_map", "gid_map"} {
		assertLiveRootlessMap(t, liveProcFile(t, child, mapping))
	}
}

func assertLiveRootlessMap(t *testing.T, mapping string) {
	t.Helper()
	lines := strings.Split(mapping, "\n")
	for index, line := range lines {
		fields := strings.Fields(line)
		if len(fields) != 3 {
			t.Fatal("invalid rootless identity map")
		}
		inside, e1 := strconv.ParseUint(fields[0], 10, 64)
		outside, e2 := strconv.ParseUint(fields[1], 10, 64)
		size, e3 := strconv.ParseUint(fields[2], 10, 64)
		if e1 != nil || e2 != nil || e3 != nil || outside < 1000 || size == 0 {
			t.Fatal("rootless identity map reaches a privileged host identity")
		}
		if index == 0 && (inside != 0 || outside != 1000 || size != 1) {
			t.Fatal("rootless namespace root no longer maps to the unprivileged helper")
		}
	}
}

// Both files are readable by UID 1000 and deliberately visible in the reader. Only their private
// categories differ; a namespace, missing file or DAC refusal cannot stand in for the MCS denial.
func (p *containerProof) checkSELinuxCategories() {
	if !p.l.(containerLauncher).selinux {
		return
	}
	t := p.t
	dir, err := os.MkdirTemp("/opt", "sam-mcs-proof-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	files := map[string]string{}
	levels := map[string]string{}
	for _, id := range []string{"LIVE1", "LIVE2"} {
		levels[id] = liveSELinuxPair(t, p.ctx, id)
		files[id] = prepareLiveMCSControl(t, p.ctx, dir, id, levels[id])
	}
	for _, pair := range [][2]string{{"LIVE1", "LIVE2"}, {"LIVE2", "LIVE1"}} {
		id, peer := pair[0], pair[1]
		name := filepath.Base(dir) + "-" + strings.ToLower(id)
		assertLiveMCSReader(t, p.ctx, name, id, levels[id], files[id], files[peer])
	}
}

func prepareLiveMCSControl(t *testing.T, ctx context.Context, dir, id, level string) string {
	t.Helper()
	mount, err := output(ctx, "docker", "inspect", "--format", "{{.MountLabel}}", innerDocker(id))
	if err != nil {
		t.Fatal(err)
	}
	parsed, err := selinux.NewContext(mount)
	if err != nil || parsed["type"] != "container_file_t" || parsed["level"] != level {
		t.Fatal("unexpected private file label")
	}
	path := filepath.Join(dir, id)
	if err := os.WriteFile(path, []byte("control-"+id+"\n"), 0o444); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, 0o444); err != nil {
		t.Fatal(err)
	}
	if err := os.Chown(path, 0, 0); err != nil {
		t.Fatal(err)
	}
	if err := selinux.SetFileLabel(path, mount); err != nil {
		t.Fatal(err)
	}
	if actual, err := selinux.LfileLabel(path); err != nil || actual != mount {
		t.Fatal("MCS control file did not retain its intended private label")
	}
	return path
}

func assertLiveMCSReader(t *testing.T, ctx context.Context, name, id, level, own, peer string) {
	t.Helper()
	const readControls = `import pathlib,sys
print(pathlib.Path('/proc/self/attr/current').read_text().strip('\x00\n'),flush=True)
print(pathlib.Path('/proof/own').read_text().strip(),flush=True)
try:
 print(pathlib.Path('/proof/peer').read_text(),flush=True)
except PermissionError as error:
 print('cross-level errno='+str(error.errno),flush=True)
 sys.exit(error.errno)
`
	args := []string{"create", "--name", name, "--label", machineLabel, "--user", "1000:1000", "--cap-drop", "ALL", "--network", "none", "--security-opt", "no-new-privileges", "--security-opt", "label=type:container_userns_t", "--security-opt", "label=level:" + level, "--volume", own + ":/proof/own:ro", "--volume", peer + ":/proof/peer:ro", "--entrypoint", "python3", slotImage, "-c", readControls}
	if err := command(ctx, "docker", args...); err != nil {
		t.Fatal(err)
	}
	defer func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		if err := command(cleanup, "docker", "rm", "--force", name); err != nil {
			t.Error(err)
		}
	}()
	// An expected EACCES exit must retain its positive control and errno evidence.
	bytes, err := exec.CommandContext(ctx, "docker", "start", "--attach", name).CombinedOutput()
	got := strings.TrimSpace(string(bytes))
	lines := strings.Split(got, "\n")
	if len(lines) < 3 {
		t.Fatalf("MCS reader never reached both files: %v", err)
	}
	actual, labelErr := selinux.NewContext(strings.TrimRight(lines[0], "\x00"))
	if labelErr != nil || actual["type"] != "container_userns_t" || actual["level"] != level {
		t.Fatal("MCS reader used an unintended kernel label")
	}
	var exit *exec.ExitError
	if !errors.As(err, &exit) || exit.ExitCode() != 13 || lines[1] != "control-"+id || lines[2] != "cross-level errno=13" {
		t.Fatalf("MCS control did not prove a same-level read and cross-level EACCES denial: %v", err)
	}
	t.Logf("%s: same-level control read; peer-level read denied by permission", id)
}
