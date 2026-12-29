//go:build integration

package bootstrap

import (
	"context"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/workspace/vm-agent/internal/config"
)

// Reaches the actual bootstrap writer, then the state write Claude needs as
// the configured user. A root mkdir under HOME used to make the latter fail.
func TestIntegration_RuntimeFilesLeaveAgentStateWritable(t *testing.T) {
	requireDockerAvailable(t)
	for _, path := range []string{"/home/node/.claude/settings.json", "~/.claude/settings.json", "/home/node/.codex/config.toml"} {
		t.Run(path, func(t *testing.T) {
			label := "/state-files-" + strings.NewReplacer("/", "-", "~", "home").Replace(path)
			id := mustStartContainer(t, config.DefaultDevcontainerImage, "devcontainer.local_folder", label)
			cfg := &config.Config{ContainerLabelKey: "devcontainer.local_folder", ContainerLabelValue: label, ContainerUser: "node", ContainerWorkDir: "/tmp"}
			if err := ensureProjectRuntimeAssets(context.Background(), cfg, nil, []ProjectRuntimeFile{{Path: path, Content: "synthetic"}}); err != nil {
				t.Fatal(err)
			}
			root := "/home/node/.claude"
			if strings.Contains(path, ".codex") {
				root = "/home/node/.codex"
			}
			// Node's exception is intentionally discarded: assertions report only the
			// operation and category, never an injected file's content.
			out, err := exec.Command("docker", "exec", "-u", "node", id, "node", "-e", `const fs=require('fs');const p=process.argv[1];fs.accessSync(p+'/'+process.argv[2]);fs.mkdirSync(p+'/projects',{recursive:true,mode:448});fs.writeFileSync(p+'/projects/write-test','synthetic',{mode:384});if(fs.statSync(p).uid!==process.getuid())process.exit(2);`, root, filepath.Base(path)).CombinedOutput()
			if err != nil {
				t.Fatalf("non-root state write after runtime injection failed: %v (output bytes=%d)", err, len(out))
			}
		})
	}
}
