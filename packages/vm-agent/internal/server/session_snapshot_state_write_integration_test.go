//go:build integration

package server

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/config"
)

// Real Docker, the shipped non-root image user, the production HOME archiver
// and production container restore (including its download and tar validation).
// This supplements the full hibernate/wake test with an actual uid boundary.
func TestIntegration_SnapshotStateWriteAfterRestore(t *testing.T) {
	start := func() string {
		t.Helper()
		out, err := exec.Command("docker", "run", "-d", "-e", "HOME=/home/node/state-roundtrip", config.DefaultDevcontainerImage, "sleep", "infinity").Output()
		if err != nil {
			t.Fatal(err)
		}
		id := strings.TrimSpace(string(out))
		t.Cleanup(func() { _ = exec.Command("docker", "rm", "-f", id).Run() })
		if err := exec.Command("docker", "exec", "-u", "node", id, "mkdir", "-p", "/home/node/state-roundtrip").Run(); err != nil {
			t.Fatal(err)
		}
		return id
	}
	sourceID, destinationID := start(), start()
	// No real credentials or conversation contents enter this fixture.
	seed := `const fs=require('fs'),p=require('path');for(const root of process.argv.slice(1)){const dir=p.join(process.env.HOME,root,'projects');fs.mkdirSync(dir,{recursive:true,mode:0o700});fs.writeFileSync(p.join(dir,'acp-1.jsonl'),'synthetic conversation\n',{mode:0o600});}`
	roots := []string{}
	for _, root := range snapshotHarnessPaths {
		if root != ".claude.json" {
			roots = append(roots, root)
		}
	}
	args := append([]string{"exec", "-u", "node", sourceID, "node", "-e", seed}, roots...)
	if err := exec.Command("docker", args...).Run(); err != nil {
		t.Fatal(err)
	}
	server := &Server{config: &config.Config{}}
	source := containerSnapshotHomeSource{server: server, target: &containerSnapshotTarget{containerID: sourceID, user: "node", workDir: "/tmp"}}
	saved := mustSaveTestHome(t, source, plainHomeLimits(1<<20, 4<<20))
	defer os.Remove(saved.path)
	if len(saved.skipped) != 0 || len(saved.leftOut) != 0 {
		t.Fatal("synthetic harness state was not fully captured")
	}
	download := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		file, err := os.Open(saved.path)
		if err != nil {
			w.WriteHeader(500)
			return
		}
		defer file.Close()
		_, _ = io.Copy(w, file)
	}))
	defer download.Close()
	server.config.ControlPlaneURL = download.URL
	target := &containerSnapshotTarget{containerID: destinationID, user: "node", workDir: "/tmp"}
	if err := server.downloadAndExtractContainerHome(context.Background(), target, download.URL, "synthetic", time.Second, plainHomeLimits(1<<20, 4<<20)); err != nil {
		t.Fatal(err)
	}
	verify := `const fs=require('fs'),p=require('path');for(const root of process.argv.slice(1)){const dir=p.join(process.env.HOME,root,'projects');const s=fs.statSync(dir);if(s.uid!==process.getuid()||(s.mode&0o777)!==0o700)process.exit(2);if(fs.readFileSync(p.join(dir,'acp-1.jsonl'),'utf8')!=='synthetic conversation\n')process.exit(3);fs.mkdirSync(p.join(dir,'after-wake'),{mode:0o700});fs.writeFileSync(p.join(dir,'after-wake','compacted.jsonl'),'synthetic',{mode:0o600});}`
	args = append([]string{"exec", "-u", "node", destinationID, "node", "-e", verify}, roots...)
	if err := exec.Command("docker", args...).Run(); err != nil {
		t.Fatalf("non-root state write after production capture/restore failed: %v", err)
	}
}
