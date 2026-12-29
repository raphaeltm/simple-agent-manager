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
	"syscall"
	"testing"
	"time"
)

type liveCgroupSlot struct {
	id             string
	helper, daemon int
	root, marker   string
}

// checkCgroupConfinement uses ordinary nested Docker defaults: supplying a namespace
// override here would hide a defective daemon default. Call after both slots start
// and again after recreation. All new cgroups belong to this disposable fixture.
func (p *containerProof) checkCgroupConfinement() {
	if !p.l.(containerLauncher).selinux {
		return
	}
	t := p.t
	probe := buildLiveCgroupProbe(t, p.ctx)
	slots := map[string]liveCgroupSlot{}
	seen := map[string]bool{liveNamespace(t, os.Getpid(), "cgroup"): true}
	for _, id := range []string{"LIVE1", "LIVE2"} {
		slot := p.resolveLiveCgroupSlot(id)
		namespace := liveNamespace(t, slot.helper, "cgroup")
		if seen[namespace] {
			t.Fatal("helper shares host or peer cgroup namespace")
		}
		seen[namespace] = true
		slots[id] = slot
	}
	// Directory existence is established outside the containers before absence is tested.
	hostMarker := liveCgroupMarker(t, filepath.Dir(slots["LIVE1"].root))
	defer removeLiveCgroupMarker(t, hostMarker)
	for _, id := range []string{"LIVE1", "LIVE2"} {
		slot := slots[id]
		slot.marker = liveCgroupMarker(t, slot.root)
		slots[id] = slot
		defer removeLiveCgroupMarker(t, slot.marker)
	}
	for _, id := range []string{"LIVE1", "LIVE2"} {
		peer := "LIVE1"
		if id == peer {
			peer = "LIVE2"
		}
		for _, privileged := range []bool{false, true} {
			p.checkNestedCgroup(slots[id], slots[peer], hostMarker, probe, privileged)
		}
	}
	t.Log("both nested roots inherit only their own read-only cgroup subtree; host/peer paths absent, writes denied and remount EPERM; host observes nested mount EROFS")
}

func (p *containerProof) resolveLiveCgroupSlot(id string) liveCgroupSlot {
	t := p.t
	waitLiveRootlessDaemon(t, p.ctx, id)
	answer, err := output(p.ctx, "docker", "inspect", "--format", "{{.State.Pid}}", innerDocker(id))
	if err != nil {
		t.Fatal("cannot resolve actual cgroup helper")
	}
	slot := liveCgroupSlot{id: id, helper: livePID(t, answer)}
	slot.root = liveHostCgroup(t, slot.helper)
	namespace := liveNamespace(t, slot.helper, "cgroup")
	processes, err := output(p.ctx, "docker", "top", innerDocker(id), "-eo", "pid,comm")
	if err != nil {
		t.Fatal("cannot observe actual dockerd")
	}
	for _, line := range strings.Split(processes, "\n") {
		fields := strings.Fields(line)
		if len(fields) == 2 && fields[1] == "dockerd" {
			if slot.daemon != 0 {
				t.Fatal("ambiguous actual dockerd")
			}
			slot.daemon = livePID(t, fields[0])
		}
	}
	if slot.daemon == 0 || liveNamespace(t, slot.daemon, "cgroup") != namespace {
		t.Fatal("dockerd did not inherit its own helper's private cgroup namespace")
	}
	for _, pid := range []int{slot.helper, slot.daemon} {
		assertLiveCgroupMount(t, pid, slot.root)
	}
	return slot
}

func liveHostCgroup(t *testing.T, pid int) string {
	t.Helper()
	for _, line := range strings.Split(liveProcFile(t, pid, "cgroup"), "\n") {
		if path, ok := strings.CutPrefix(line, "0::/"); ok && path != "" {
			root := filepath.Join("/sys/fs/cgroup", path)
			if _, err := os.Stat(filepath.Join(root, "cgroup.procs")); err == nil {
				return root
			}
		}
	}
	t.Fatal("helper has no host-resolved private cgroup subtree")
	return ""
}

func assertLiveCgroupMount(t *testing.T, pid int, root string) {
	t.Helper()
	want, err := os.Stat(root)
	if err != nil {
		t.Fatal("missing host cgroup positive control")
	}
	got, err := os.Stat(filepath.Join("/proc", strconv.Itoa(pid), "root/sys/fs/cgroup"))
	if err != nil || !os.SameFile(want, got) {
		t.Fatal("cgroup mount does not refer to exactly its own helper subtree")
	}
	found := 0
	for _, line := range strings.Split(liveProcFile(t, pid, "mountinfo"), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 10 || fields[4] != "/sys/fs/cgroup" {
			continue
		}
		_, tail, ok := strings.Cut(line, " - ")
		if !ok || !strings.HasPrefix(tail, "cgroup2 ") || !strings.Contains(","+fields[5]+",", ",ro,") {
			t.Fatal("actual cgroup mount is not read-only cgroup2")
		}
		found++
	}
	if found == 0 {
		t.Fatal("missing actual cgroup mount")
	}
}

func liveCgroupMarker(t *testing.T, parent string) string {
	t.Helper()
	dir, err := os.MkdirTemp(parent, "sam-cgroup-proof-")
	if err != nil {
		t.Fatal("cannot create disposable cgroup positive control")
	}
	t.Cleanup(func() {
		removeLiveCgroupMarker(t, dir)
	})
	if err := os.Chmod(dir, 0o755); err != nil {
		t.Fatal("cannot establish cgroup marker traversal positive")
	}
	control := filepath.Join(dir, "cgroup.procs")
	// Only the new empty fixture cgroup is changed. Nested root maps to host UID1000;
	// proving ownership removes DAC as an explanation for the expected EROFS.
	if err := os.Chown(control, 1000, 1000); err != nil {
		t.Fatal("cannot establish cgroup control DAC positive")
	}
	file, err := os.OpenFile(control, os.O_WRONLY, 0)
	if err != nil {
		t.Fatal("host cannot write-open disposable cgroup control")
	}
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(dir); err != nil {
		t.Fatal("missing cgroup marker positive control")
	}
	return dir
}

func removeLiveCgroupMarker(t *testing.T, dir string) {
	t.Helper()
	if err := os.Remove(dir); err != nil && !os.IsNotExist(err) {
		t.Error("cannot remove disposable cgroup control")
	}
}

func (p *containerProof) checkNestedCgroup(slot, peer liveCgroupSlot, host string, probe []byte, privileged bool) {
	t := p.t
	id, helper, daemon, root, own := slot.id, slot.helper, slot.daemon, slot.root, slot.marker
	path := filepath.Join(p.layout.SlotDir(id), ".sam-cgroup-probe")
	if err := os.WriteFile(path, probe, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, 0o755); err != nil {
		t.Fatal(err)
	}
	defer os.Remove(path)
	name := "sam-cgroup-proof"
	// Ordinary Docker defaults and its supported privileged variant must both stay
	// beneath the helper boundary. Neither gets binds or a cgroup namespace override.
	args := []string{"exec", slotContainer(id), "docker", "run", "--detach", "--name", name}
	mode := "ordinary"
	if privileged {
		args = append(args, "--privileged")
		mode = "privileged"
	}
	args = append(args, "alpine", "sleep", "120")
	if err := command(p.ctx, "docker", args...); err != nil {
		t.Fatal("normal nested Docker did not start cgroup control")
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		if err := command(ctx, "docker", "exec", slotContainer(id), "docker", "rm", "--force", name); err != nil {
			t.Error("cannot remove nested cgroup control")
		}
	}()
	answer, err := output(p.ctx, "docker", "exec", slotContainer(id), "docker", "inspect", "--format", "{{.State.Pid}}", name)
	if err != nil {
		t.Fatal("cannot inspect actual nested process")
	}
	nested := p.liveNestedHostPID(id, helper, livePID(t, answer))
	if liveNamespace(t, nested, "cgroup") != liveNamespace(t, daemon, "cgroup") {
		t.Fatal("nested root did not inherit its own dockerd cgroup namespace")
	}
	assertLiveCgroupMount(t, nested, root)
	verifyPinned := pinLiveCgroupWriteMount(t, nested, filepath.Join(own, "cgroup.procs"), liveNamespace(t, daemon, "cgroup"))
	defer verifyPinned()
	if err := command(p.ctx, "docker", "exec", slotContainer(id), "docker", "cp", slotInside+"/.sam-cgroup-probe", name+":/sam-cgroup-probe"); err != nil {
		t.Fatal("cannot copy static cgroup control into normal nested container")
	}
	before := map[string]string{}
	for _, marker := range []string{own, peer.marker, host} {
		control := filepath.Join(marker, "cgroup.procs")
		bytes, err := os.ReadFile(control)
		if err != nil {
			t.Fatal("cannot read host cgroup sentinel")
		}
		before[control] = string(bytes)
	}
	visible := func(path string) string {
		rel, err := filepath.Rel("/sys/fs/cgroup", path)
		if err != nil || strings.HasPrefix(rel, "..") {
			t.Fatal("invalid host cgroup marker")
		}
		return filepath.Join("/sys/fs/cgroup", rel)
	}
	// This fixed probe emits only public assertion names, never workspace data.
	// output() drops stdout on an exit error, which would erase the failed control.
	bytes, err := exec.CommandContext(p.ctx, "docker", "exec", slotContainer(id), "docker", "exec", name, "/sam-cgroup-probe", filepath.Join("/sys/fs/cgroup", filepath.Base(own)), visible(peer.marker), visible(host), mode).CombinedOutput()
	got := strings.TrimSpace(string(bytes))
	if err != nil || got != "own=present host=ENOENT peer=ENOENT write=denied remount=EPERM" {
		t.Fatalf("nested cgroup controls (%s) did not reach exact kernel outcomes: %s (%v)", mode, got, err)
	}
	for control, content := range before {
		after, err := os.ReadFile(control)
		if err != nil || string(after) != content {
			t.Fatal("host cgroup sentinel changed")
		}
	}
}

// Pin the actual proc directory across the probe so PID reuse cannot substitute a
// different process. The host can write-open this exact control through its own
// mount, but must see EROFS through the nested mount, independently of nested MAC.
func pinLiveCgroupWriteMount(t *testing.T, pid int, control, namespace string) func() {
	t.Helper()
	procPath := filepath.Join("/proc", strconv.Itoa(pid))
	proc, err := os.Open(procPath)
	if err != nil {
		t.Fatal("cannot pin actual nested process")
	}
	t.Cleanup(func() { _ = proc.Close() })
	pinned, err := proc.Stat()
	if err != nil {
		t.Fatal("cannot inspect pinned nested process")
	}
	projected := filepath.Join("/proc/self/fd", strconv.Itoa(int(proc.Fd())), "root/sys/fs/cgroup", filepath.Base(filepath.Dir(control)), "cgroup.procs")
	check := func() {
		assertPinnedCgroupWriteMount(t, pid, procPath, control, projected, namespace, pinned)
	}
	check()
	return func() {
		defer proc.Close()
		check()
	}
}

func assertPinnedCgroupWriteMount(t *testing.T, pid int, procPath, control, projected, namespace string, pinned os.FileInfo) {
	t.Helper()
	current, err := os.Stat(procPath)
	if err != nil || !os.SameFile(pinned, current) || liveNamespace(t, pid, "cgroup") != namespace {
		t.Fatal("pinned nested identity or own cgroup namespace changed")
	}
	host, err := os.Stat(control)
	if err != nil {
		t.Fatal("missing host write-open positive control")
	}
	inside, err := os.Stat(projected)
	if err != nil || !os.SameFile(host, inside) {
		t.Fatal("nested projected cgroup control differs from host inode")
	}
	file, err := os.OpenFile(control, os.O_WRONLY, 0)
	if err != nil {
		t.Fatal("host write-open positive failed")
	}
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}
	file, err = os.OpenFile(projected, os.O_WRONLY, 0)
	if err == nil {
		_ = file.Close()
	}
	if !errors.Is(err, syscall.EROFS) {
		t.Fatal("host did not observe EROFS through the nested cgroup mount")
	}
}

func (p *containerProof) liveNestedHostPID(id string, helper, namespacePID int) int {
	t := p.t
	depth := len(liveProcessStatus(t, helper)["NSpid:"])
	if depth < 2 {
		t.Fatal("helper lacks private PID namespace positive control")
	}
	processes, err := output(p.ctx, "docker", "top", innerDocker(id), "-eo", "pid")
	if err != nil {
		t.Fatal("cannot map actual nested process to host PID")
	}
	found := 0
	for _, line := range strings.Split(processes, "\n") {
		pid, err := strconv.Atoi(strings.TrimSpace(line))
		if err != nil || pid <= 0 {
			continue
		}
		ids := liveProcessStatus(t, pid)["NSpid:"]
		if len(ids) > depth && ids[depth-1] == strconv.Itoa(namespacePID) {
			if found != 0 {
				t.Fatal("ambiguous nested process mapping")
			}
			found = pid
		}
	}
	if found == 0 {
		t.Fatal("nested process was not observed on host")
	}
	return found
}

func buildLiveCgroupProbe(t *testing.T, ctx context.Context) []byte {
	t.Helper()
	dir := t.TempDir()
	source, binary := filepath.Join(dir, "main.go"), filepath.Join(dir, "probe")
	if err := os.WriteFile(source, []byte(liveCgroupProbeSource), 0o600); err != nil {
		t.Fatal(err)
	}
	cmd := exec.CommandContext(ctx, "go", "build", "-o", binary, source)
	cmd.Env = append(os.Environ(), "CGO_ENABLED=0")
	if err := cmd.Run(); err != nil {
		t.Fatal("cannot build static cgroup kernel control")
	}
	bytes, err := os.ReadFile(binary)
	if err != nil {
		t.Fatal(err)
	}
	return bytes
}

const liveCgroupProbeSource = `package main
import ("errors"; "fmt"; "os"; "path/filepath"; "syscall")
func require(ok bool, step string) { if !ok { fmt.Println("cgroup control failed: "+step); os.Exit(2) } }
func main() {
 require(len(os.Args)==5 && os.Geteuid()==0,"arguments-and-root")
 own,peer,host:=os.Args[1],os.Args[2],os.Args[3]
 info,err:=os.Stat(own); require(err==nil && info.IsDir(),"own-marker-present")
 for index,path:=range []string{peer,host} { _,err=os.Stat(path); step:="peer-marker-ENOENT"; if index==1 { step="host-marker-ENOENT" }; require(errors.Is(err,syscall.ENOENT),step) }
 control:=filepath.Join(own,"cgroup.procs")
 info,err=os.Stat(control); require(err==nil,"own-control-present")
 stat,ok:=info.Sys().(*syscall.Stat_t); require(ok && stat.Uid==uint32(os.Geteuid()) && info.Mode().Perm()&0200!=0,"own-control-DAC-positive")
 _,err=os.ReadFile(control); require(err==nil,"own-control-read-positive")
 temp,err:=os.CreateTemp("/tmp","sam-write-positive-"); require(err==nil,"temp-create-positive")
 _,err=temp.WriteString("positive"); require(err==nil,"temp-write-positive"); require(temp.Close()==nil,"temp-close-positive"); require(os.Remove(temp.Name())==nil,"temp-remove-positive")
 require(os.Args[4]=="ordinary" || os.Args[4]=="privileged","known-probe-mode")
 if os.Args[4]=="privileged" {
  dir,err:=os.MkdirTemp("/tmp","sam-mount-positive-"); require(err==nil,"mount-directory-positive")
  require(syscall.Mount("tmpfs",dir,"tmpfs",0,"size=4096")==nil,"tmpfs-mount-positive")
  require(syscall.Mount("",dir,"",syscall.MS_REMOUNT|syscall.MS_RDONLY,"")==nil,"tmpfs-remount-readonly-positive")
  require(syscall.Mount("",dir,"",syscall.MS_REMOUNT,"")==nil,"tmpfs-remount-writable-positive")
  require(syscall.Unmount(dir,0)==nil,"tmpfs-unmount-positive"); require(os.Remove(dir)==nil,"mount-directory-remove-positive")
 }
 file,err:=os.OpenFile(control,os.O_WRONLY,0); if err==nil { file.Close() }; require(errors.Is(err,syscall.EACCES)||errors.Is(err,syscall.EROFS),"cgroup-write-denied")
 err=syscall.Mount("","/sys/fs/cgroup","",syscall.MS_REMOUNT,""); require(errors.Is(err,syscall.EPERM),"cgroup-remount-EPERM")
 fmt.Println("own=present host=ENOENT peer=ENOENT write=denied remount=EPERM")
}
`
