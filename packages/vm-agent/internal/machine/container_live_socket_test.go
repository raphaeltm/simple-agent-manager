//go:build integration

package machine

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

// Fedora 44's pinned MCS policy does not constrain stream-socket connectto by private process
// categories. The real peer-socket boundary is the workspace's mount namespace. Verify actual
// host socket/file presence and own-container positives before requiring peer paths to be absent.
func (p *containerProof) checkPeerDockerPaths() {
	sockets := map[string]string{}
	files := map[string]string{}
	for _, id := range []string{"LIVE1", "LIVE2"} {
		waitLiveRootlessDaemon(p.t, p.ctx, id)
		path := filepath.Join(p.layout.SlotDir(id), "run", "docker.sock")
		info, err := os.Lstat(path)
		if err != nil || info.Mode()&os.ModeSocket == 0 {
			p.t.Fatal("peer-path control has no real host Docker socket")
		}
		sockets[id] = path
		files[id] = filepath.Join(p.layout.SlotDir(id), "work", ".sam-peer-path-control")
		if err := os.WriteFile(files[id], []byte("control-"+id+"\n"), 0o644); err != nil {
			p.t.Fatal(err)
		}
		if err := os.Chmod(files[id], 0o644); err != nil {
			p.t.Fatal(err)
		}
		defer os.Remove(files[id])
	}
	for _, pair := range [][2]string{{"LIVE1", "LIVE2"}, {"LIVE2", "LIVE1"}} {
		id, peer := pair[0], pair[1]
		p.assertPeerDockerPaths(id, sockets[peer], files[peer])
		bytes, err := os.ReadFile(files[peer])
		if err != nil || string(bytes) != "control-"+peer+"\n" {
			p.t.Fatal("peer-path control's real host file changed")
		}
	}
}

func (p *containerProof) assertPeerDockerPaths(id, peerSocket, peerFile string) {
	const script = `import http.client,pathlib,socket,sys
own,peer_socket,peer_file=sys.argv[1:]
class Docker(http.client.HTTPConnection):
 def connect(self):
  self.sock=socket.socket(socket.AF_UNIX,socket.SOCK_STREAM)
  self.sock.settimeout(5)
  self.sock.connect('/workspaces/run/docker.sock')
c=Docker('localhost',timeout=5)
c.request('GET','/_ping'); r=c.getresponse()
if r.status!=200 or r.read()!=b'OK': sys.exit(2)
c.close(); print('own Docker=OK',flush=True)
if pathlib.Path('/workspaces/work/.sam-peer-path-control').read_text()!='control-'+own+'\n': sys.exit(2)
print('own file=OK',flush=True)
s=socket.socket(socket.AF_UNIX,socket.SOCK_STREAM); s.settimeout(5)
try:
 s.connect(peer_socket)
 sys.exit(2)
except FileNotFoundError as error:
 print('peer socket errno='+str(error.errno),flush=True)
finally: s.close()
try:
 pathlib.Path(peer_file).read_text()
 sys.exit(2)
except FileNotFoundError as error:
 print('peer file errno='+str(error.errno),flush=True)
`
	bytes, err := exec.CommandContext(p.ctx, "docker", "exec", slotContainer(id), "python3", "-c", script, id, peerSocket, peerFile).CombinedOutput()
	if err != nil || strings.TrimSpace(string(bytes)) != "own Docker=OK\nown file=OK\npeer socket errno=2\npeer file errno=2" {
		p.t.Fatal("actual workspace did not prove own Docker/file access and absent real peer paths")
	}
	p.t.Logf("%s: own Docker/file controls succeed; verified real peer socket/file are outside its mount namespace", id)
}
