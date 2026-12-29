//go:build integration

package machine

import (
	"context"
	"errors"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"

	"github.com/opencontainers/selinux/go-selinux"
)

func (p *containerProof) checkWorkspaceConfinement() {
	if !p.l.(containerLauncher).selinux {
		return
	}
	probe := buildLiveNamespaceProbe(p.t, p.ctx)
	seen := map[string]bool{}
	for _, id := range []string{"LIVE1", "LIVE2"} {
		assertLiveWorkspaceCredentials(p.t, p.ctx, id, seen)
		path := filepath.Join(p.layout.SlotDir(id), ".sam-kernel-probe")
		if err := os.WriteFile(path, probe, 0o755); err != nil {
			p.t.Fatal(err)
		}
		if err := os.Chmod(path, 0o755); err != nil {
			p.t.Fatal(err)
		}
		// Both real containers execute these exact bytes. Missing tools, unsupported options and
		// a globally disabled user namespace facility cannot pass the helper's positive control.
		for _, operation := range []string{"clone", "unshare", "proc"} {
			assertLiveNamespaceProbe(p.t, p.ctx, innerDocker(id), operation, false)
			assertLiveNamespaceProbe(p.t, p.ctx, slotContainer(id), operation, true)
		}
		assertLiveNamespaceProbe(p.t, p.ctx, slotContainer(id), "mount", true)
		if err := os.Remove(path); err != nil {
			p.t.Fatal(err)
		}
		p.checkLiveBrokerIdentity(id)
	}
}

func assertLiveWorkspaceCredentials(t *testing.T, ctx context.Context, id string, seen map[string]bool) {
	t.Helper()
	answer, err := output(ctx, "docker", "inspect", "--format", "{{.State.Pid}}", slotContainer(id))
	if err != nil {
		t.Fatal(err)
	}
	pid := livePID(t, answer)
	status := liveProcessStatus(t, pid)
	if strings.Join(status["Uid:"], " ") != "1000 1000 1000 1000" || strings.Join(status["NoNewPrivs:"], " ") != "1" || strings.Join(status["Seccomp:"], " ") != "2" {
		t.Fatal("workspace lost UID 1000, no-new-privileges or its syscall filter")
	}
	for _, field := range []string{"CapEff:", "CapPrm:", "CapInh:", "CapAmb:", "CapBnd:"} {
		fields := status[field]
		if len(fields) != 1 {
			t.Fatalf("missing workspace %s", field)
		}
		value, err := strconv.ParseUint(fields[0], 16, 64)
		if err != nil || value != 0 {
			t.Fatalf("workspace %s is not zero", field)
		}
	}
	pidNS := liveNamespace(t, pid, "pid")
	if pidNS == liveNamespace(t, os.Getpid(), "pid") || seen[pidNS] {
		t.Fatal("workspace can see host or peer processes")
	}
	seen[pidNS] = true
	level := liveSELinuxPair(t, ctx, id)
	label, err := selinux.NewContext(liveProcFile(t, pid, "attr/current"))
	if err != nil || label["type"] != "container_userns_t" || label["level"] != level {
		t.Fatal("kernel workspace label differs from its private paired type")
	}
}

func assertLiveNamespaceProbe(t *testing.T, ctx context.Context, container, operation string, denied bool) {
	t.Helper()
	bytes, err := exec.CommandContext(ctx, "docker", "exec", container, slotInside+"/.sam-kernel-probe", operation).CombinedOutput()
	answer := strings.TrimSpace(string(bytes))
	if !denied {
		if err != nil || answer != "allowed" {
			t.Fatalf("helper's %s positive control failed: %v", operation, err)
		}
		return
	}
	var exit *exec.ExitError
	if !errors.As(err, &exit) || exit.ExitCode() != 77 || answer != "denied errno=1" {
		t.Fatalf("workspace %s did not prove an actual EPERM refusal: %v", operation, err)
	}
	if operation == "mount" {
		t.Log("direct workspace proc mount returns EPERM; helper proc mount succeeds in its mapped namespaces")
	} else {
		t.Logf("%s: helper %s succeeds; workspace returns EPERM", container, operation)
	}
}

func buildLiveNamespaceProbe(t *testing.T, ctx context.Context) []byte {
	t.Helper()
	dir := t.TempDir()
	source, binary := filepath.Join(dir, "main.go"), filepath.Join(dir, "probe")
	if err := os.WriteFile(source, []byte(liveNamespaceProbeSource), 0o600); err != nil {
		t.Fatal(err)
	}
	cmd := exec.CommandContext(ctx, "go", "build", "-o", binary, source)
	cmd.Env = append(os.Environ(), "CGO_ENABLED=0")
	if bytes, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("build static namespace control: %v: %s", err, bytes)
	}
	bytes, err := os.ReadFile(binary)
	if err != nil {
		t.Fatal(err)
	}
	return bytes
}

// Go performs unshare in the single-threaded pre-exec child, never in the multithreaded runtime.
// The clone and mount controls use the same static binary in both actual containers.
const liveNamespaceProbeSource = `package main
import ("errors"; "fmt"; "os"; "os/exec"; "syscall")
func result(err error) {
 if err == nil { fmt.Println("allowed"); return }
 if errors.Is(err, syscall.EPERM) { fmt.Println("denied errno=1"); os.Exit(77) }
 fmt.Println("unexpected namespace control failure"); os.Exit(2)
}
func mountProc(private bool) error {
 if private && os.Getpid() != 1 { return errors.New("not a private PID namespace") }
 dir, err := os.MkdirTemp("/tmp", "sam-proc-control-"); if err != nil { return err }; defer os.Remove(dir)
 if err = syscall.Mount("proc",dir,"proc",0,""); err != nil { return err }
 defer syscall.Unmount(dir,0)
 _, err = os.Stat(dir+"/1/status"); return err
}
func run(operation string) error {
 self, err := os.Executable(); if err != nil { return err }
 cmd := exec.Command("/bin/true")
 attrs := &syscall.SysProcAttr{
  UidMappings: []syscall.SysProcIDMap{{ContainerID:0,HostID:1000,Size:1}},
  GidMappings: []syscall.SysProcIDMap{{ContainerID:0,HostID:1000,Size:1}},
  GidMappingsEnableSetgroups:false,
 }
 switch operation {
 case "clone": attrs.Cloneflags = syscall.CLONE_NEWUSER
 case "unshare": attrs.Unshareflags = syscall.CLONE_NEWUSER
 case "proc":
  cmd = exec.Command(self,"mounted")
  attrs.Cloneflags = syscall.CLONE_NEWUSER|syscall.CLONE_NEWNS|syscall.CLONE_NEWPID
 default: return errors.New("unknown control")
 }
 cmd.Env = []string{"PATH=/usr/bin:/bin"}; cmd.SysProcAttr = attrs
 return cmd.Run()
}
func main() {
 if len(os.Args) != 2 { os.Exit(2) }
 if os.Args[1] == "mounted" { if mountProc(true) != nil { os.Exit(2) }; return }
 if os.Args[1] == "mount" { result(mountProc(false)); return }
 result(run(os.Args[1]))
}
`

func (p *containerProof) checkLiveBrokerIdentity(id string) {
	peer := "LIVE1"
	if id == peer {
		peer = "LIVE2"
	}
	// This is an external fixture injection over stdin, not a credential available to chat code.
	// Only response codes and the broker's public kernel label return to the test process.
	const script = `import http.client,socket,sys
secret=sys.stdin.readline().strip()
path,own,peer=sys.argv[1:]
class Broker(http.client.HTTPConnection):
 def connect(self):
  self.sock=socket.socket(socket.AF_UNIX,socket.SOCK_STREAM)
  self.sock.connect(path)
c=Broker('localhost',timeout=5); c.connect()
# Python limits getsockopt buffers to 1024 bytes.
print(c.sock.getsockopt(socket.SOL_SOCKET,socket.SO_PEERSEC,1024).decode().strip('\x00\n'),flush=True)
for slot,token in [(own,secret),(peer,secret),(own,'wrong-secret')]:
 c.request('GET','/slots/'+slot+'/usage',headers={'Authorization':'Bearer '+token})
 r=c.getresponse(); print(r.status,flush=True); r.read()
c.close()
`
	cmd := exec.CommandContext(p.ctx, "docker", "exec", "-i", slotContainer(id), "python3", "-c", script, p.layout.BrokerSocket(), id, peer)
	cmd.Stdin = strings.NewReader(p.r.slots.get(id).Secret + "\n")
	bytes, err := cmd.Output()
	lines := strings.Split(strings.TrimSpace(string(bytes)), "\n")
	if err != nil || len(lines) != 4 {
		p.t.Fatal("broker control did not reach the live authenticated listener")
	}
	label, labelErr := selinux.NewContext(lines[0])
	level, levelErr := slotSELinuxLevel(p.ctx, slotContainer(id))
	// SELinux gives the accepted stream endpoint the connecting workspace's MLS range.
	// The listening socket's shared level is checked separately through its actual descriptor.
	if labelErr != nil || levelErr != nil || label["type"] != "container_userns_t" || label["level"] != level || strings.Join(lines[1:], " ") != "200 401 401" {
		p.t.Fatal("broker did not retain its scoped kernel context and per-slot authorization")
	}
	p.t.Logf("%s: own broker request accepted; peer identity and unauthenticated request refused", id)
}

func assertLiveBrokerListenerContext(t *testing.T, listener net.Listener) {
	t.Helper()
	connection, ok := listener.(syscall.Conn)
	if !ok {
		t.Fatal("broker listener has no kernel descriptor")
	}
	raw, err := connection.SyscallConn()
	if err != nil {
		t.Fatal(err)
	}
	var label string
	var labelErr error
	err = raw.Control(func(fd uintptr) {
		// Follow the pinned descriptor to the sockfs inode, never the bound filesystem path.
		label, labelErr = selinux.FileLabel("/proc/self/fd/" + strconv.FormatUint(uint64(fd), 10))
	})
	context, contextErr := selinux.NewContext(label)
	if err != nil || labelErr != nil || contextErr != nil || context["type"] != "container_userns_t" || context["level"] != "s0" {
		t.Fatal("broker listening socket lost its shared paired context")
	}
	t.Log("actual broker listener descriptor retains container_userns_t:s0")
}
