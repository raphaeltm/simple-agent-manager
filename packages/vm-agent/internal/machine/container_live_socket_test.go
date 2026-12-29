//go:build integration

package machine

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/opencontainers/selinux/go-selinux"
)

// Socket namespace invisibility is not a connectto control. Expose both actual sockets without
// relabeling, so only the peer daemon's private categories differ from the successful own daemon.
func (p *containerProof) checkSELinuxDockerSockets() {
	if !p.l.(containerLauncher).selinux {
		return
	}
	sockets := map[string]string{}
	levels := map[string]string{}
	var mode os.FileMode
	for _, id := range []string{"LIVE1", "LIVE2"} {
		path := filepath.Join(p.layout.SlotDir(id), "run", "docker.sock")
		info, err := os.Lstat(path)
		if err != nil {
			p.t.Fatal(err)
		}
		stat, ok := info.Sys().(*syscall.Stat_t)
		if !ok || stat.Uid != 1000 || info.Mode()&os.ModeSocket == 0 || info.Mode().Perm()&0o200 == 0 {
			p.t.Fatal("Docker socket DAC is not writable by the control's UID 1000")
		}
		if mode != 0 && mode != info.Mode() {
			p.t.Fatal("peer Docker sockets have different DAC modes")
		}
		mode = info.Mode()
		sockets[id] = path
		levels[id] = liveSELinuxPair(p.t, p.ctx, id)
	}
	for _, pair := range [][2]string{{"LIVE1", "LIVE2"}, {"LIVE2", "LIVE1"}} {
		id, peer := pair[0], pair[1]
		name := filepath.Base(p.layout.Root) + "-socket-" + strings.ToLower(id)
		assertLiveDockerSocketReader(p.t, p.ctx, name, levels[id], sockets[id], sockets[peer])
	}
}

func assertLiveDockerSocketReader(t *testing.T, ctx context.Context, name, level, own, peer string) {
	t.Helper()
	const script = `import http.client,pathlib,socket,sys
print(pathlib.Path('/proc/self/attr/current').read_text().strip('\x00\n'),flush=True)
class Docker(http.client.HTTPConnection):
 def connect(self):
  self.sock=socket.socket(socket.AF_UNIX,socket.SOCK_STREAM)
  self.sock.settimeout(5)
  self.sock.connect('/proof/own.sock')
c=Docker('localhost',timeout=5); c.connect()
print(c.sock.getsockopt(socket.SOL_SOCKET,socket.SO_PEERSEC,4096).decode().strip('\x00\n'),flush=True)
c.request('GET','/_ping'); r=c.getresponse()
if r.status!=200 or r.read()!=b'OK': sys.exit(2)
c.close(); print('own ping=OK',flush=True)
s=socket.socket(socket.AF_UNIX,socket.SOCK_STREAM); s.settimeout(5)
try:
 s.connect('/proof/peer.sock')
except PermissionError as error:
 print('peer connect errno='+str(error.errno),flush=True)
 sys.exit(error.errno)
finally: s.close()
sys.exit(2)
`
	args := []string{"create", "--name", name, "--label", machineLabel, "--user", "1000:1000", "--cap-drop", "ALL", "--network", "none", "--security-opt", "no-new-privileges", "--security-opt", "label=type:container_userns_t", "--security-opt", "label=level:" + level,
		"--volume", own + ":/proof/own.sock:ro", "--volume", peer + ":/proof/peer.sock:ro", "--entrypoint", "python3", slotImage, "-c", script}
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
	bytes, err := exec.CommandContext(ctx, "docker", "start", "--attach", name).CombinedOutput()
	lines := strings.Split(strings.TrimSpace(string(bytes)), "\n")
	if len(lines) != 4 {
		t.Fatal("socket control never reached its own positive and peer refusal")
	}
	for _, line := range lines[:2] {
		actual, err := selinux.NewContext(strings.TrimRight(line, "\x00"))
		if err != nil || actual["type"] != "container_userns_t" || actual["level"] != level {
			t.Fatal("socket reader or own Docker daemon had an unexpected kernel label")
		}
	}
	var exit *exec.ExitError
	if !errors.As(err, &exit) || exit.ExitCode() != 13 || lines[2] != "own ping=OK" || lines[3] != "peer connect errno=13" {
		t.Fatal("socket control did not prove own Docker access and an actual peer EACCES denial")
	}
	t.Log("own Docker ping accepted; directly exposed peer Docker socket connect refused with EACCES")
}
