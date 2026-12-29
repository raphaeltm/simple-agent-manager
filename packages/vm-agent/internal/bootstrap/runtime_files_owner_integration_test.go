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
	for _, tc := range []struct{ path, home string }{
		{"/home/node/.claude/settings.json", "/home/node"},
		{"~/.claude/settings.json", "/home/node"},
		{"/home/node/.codex/config.toml", "/home/node"},
		{"/home/node/custom/.claude/settings.json", "/home/node/custom"},
		{"~/.claude/settings.json", "/home/node/custom"},
		{"/tmp/home-alias/.claude/settings.json", "/home/node"},
	} {
		t.Run(tc.home+tc.path, func(t *testing.T) {
			path := tc.path
			label := "/state-files-" + strings.NewReplacer("/", "-", "~", "home").Replace(path)
			id := mustStartContainer(t, config.DefaultDevcontainerImage, "devcontainer.local_folder", label)
			cfg := &config.Config{ContainerLabelKey: "devcontainer.local_folder", ContainerLabelValue: label, ContainerUser: "node", ContainerWorkDir: "/tmp"}
			if tc.home != "/home/node" {
				stateFixtureDocker(t, id, "node", "mkdir", "-p", tc.home)
			}
			if strings.HasPrefix(path, "/tmp/home-alias/") {
				stateFixtureDocker(t, id, "root", "ln", "-s", tc.home, "/tmp/home-alias")
			}
			env := []ProjectRuntimeEnvVar{{Key: " HOME ", Value: tc.home}}
			if err := ensureProjectRuntimeAssets(context.Background(), cfg, env, []ProjectRuntimeFile{{Path: path, Content: "synthetic"}}); err != nil {
				t.Fatal(err)
			}
			root := tc.home + "/.claude"
			if strings.Contains(path, ".codex") {
				root = tc.home + "/.codex"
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

func TestIntegration_RuntimeFilesRespectStateRootOverrides(t *testing.T) {
	requireDockerAvailable(t)
	for _, key := range []string{"CLAUDE_CONFIG_DIR", "CODEX_HOME", "XDG_DATA_HOME"} {
		for _, source := range []string{"image", "runtime-overlay"} {
			t.Run(key+"/"+source, func(t *testing.T) {
				const root = "/tmp/agent-state-override"
				label := "/state-override-" + key + "-" + source
				var extra []string
				var env []ProjectRuntimeEnvVar
				if source == "image" {
					extra = []string{"-e", key + "=" + root}
				} else {
					env = []ProjectRuntimeEnvVar{{Key: " " + key + " ", Value: root}}
				}
				id := mustStartContainer(t, config.DefaultDevcontainerImage, "devcontainer.local_folder", label, extra...)
				cfg := &config.Config{ContainerLabelKey: "devcontainer.local_folder", ContainerLabelValue: label, ContainerUser: "node", ContainerWorkDir: "/tmp"}
				if err := ensureProjectRuntimeAssets(context.Background(), cfg, env, []ProjectRuntimeFile{{Path: root + "/settings.json", Content: "synthetic"}}); err != nil {
					t.Fatal(err)
				}
				if err := exec.Command("docker", "exec", "-u", "node", id, "node", "-e", `const fs=require('fs');const p=process.argv[1];if(fs.statSync(p).uid!==process.getuid()||(fs.statSync(p).mode&0o777)!==0o700)process.exit(2);fs.mkdirSync(p+'/projects',{mode:0o700});fs.writeFileSync(p+'/projects/write-test','synthetic',{mode:0o600});`, root).Run(); err != nil {
					t.Fatalf("state override is not user-owned and writable: %v", err)
				}
			})
		}
	}
}

func TestIntegration_RuntimeFilesDiagnoseExistingDeniedState(t *testing.T) {
	requireDockerAvailable(t)
	id := mustStartContainer(t, config.DefaultDevcontainerImage, "devcontainer.local_folder", "/denied-runtime-file")
	stateFixtureDocker(t, id, "root", "mkdir", "-p", "/home/node/.claude")
	cfg := &config.Config{ContainerLabelKey: "devcontainer.local_folder", ContainerLabelValue: "/denied-runtime-file", ContainerUser: "node", ContainerWorkDir: "/tmp"}
	err := ensureProjectRuntimeAssets(context.Background(), cfg, nil, []ProjectRuntimeFile{{Path: "~/.claude/settings.json", Content: "private-content-canary"}})
	want := "runtime_file_write_failed: phase=runtime_files folder=HOME/.claude category=permission_denied"
	if err == nil || err.Error() != want {
		t.Fatalf("error=%v, want bounded phase/folder/category", err)
	}
	// This is detection only. The older folder must keep its root owner and mode.
	out, err := exec.Command("docker", "exec", id, "stat", "-c", "%u:%a", "/home/node/.claude").Output()
	if err != nil || strings.TrimSpace(string(out)) != "0:755" {
		t.Fatal("existing ownership or mode changed")
	}
}

func TestIntegration_RuntimeFileUpdateInsideReadOnlyParent(t *testing.T) {
	requireDockerAvailable(t)
	for _, kind := range []string{"writable-file", "read-only-file", "absent-file"} {
		t.Run(kind, func(t *testing.T) {
			exerciseRuntimeFileReadOnlyParent(t, kind)
		})
	}
}

func TestIntegration_RuntimeSystemFileStillUsesRoot(t *testing.T) {
	requireDockerAvailable(t)
	id := mustStartContainer(t, config.DefaultDevcontainerImage, "devcontainer.local_folder", "/system-runtime-file")
	cfg := &config.Config{ContainerLabelKey: "devcontainer.local_folder", ContainerLabelValue: "/system-runtime-file", ContainerUser: "node", ContainerWorkDir: "/tmp"}
	// An unrelated unusable override must not block valid system injection.
	stateFixtureDocker(t, id, "root", "ln", "-s", "/no-such-state-parent/root", "/tmp/broken-state-root")
	env := []ProjectRuntimeEnvVar{{Key: "CLAUDE_CONFIG_DIR", Value: "/tmp/broken-state-root"}}
	if err := ensureProjectRuntimeAssets(context.Background(), cfg, env, []ProjectRuntimeFile{{Path: "/etc/sam/control", Content: "synthetic"}}); err != nil {
		t.Fatal(err)
	}
	out, err := exec.Command("docker", "exec", id, "stat", "-c", "%u", "/etc/sam/control").Output()
	if err != nil || strings.TrimSpace(string(out)) != "0" {
		t.Fatal("system file lost its root writer")
	}
}

func TestIntegration_RuntimeRootFileSymlinkRefused(t *testing.T) {
	requireDockerAvailable(t)
	id := mustStartContainer(t, config.DefaultDevcontainerImage, "devcontainer.local_folder", "/system-runtime-symlink")
	stateFixtureDocker(t, id, "node", "sh", "-c", "printf synthetic-original > /home/node/control")
	stateFixtureDocker(t, id, "root", "ln", "-s", "/home/node/control", "/etc/sam-control")
	cfg := &config.Config{ContainerLabelKey: "devcontainer.local_folder", ContainerLabelValue: "/system-runtime-symlink", ContainerUser: "node", ContainerWorkDir: "/tmp"}
	err := ensureProjectRuntimeAssets(context.Background(), cfg, nil, []ProjectRuntimeFile{{Path: "/etc/sam-control", Content: "synthetic-replacement"}})
	if err == nil || err.Error() != "runtime_file_write_failed: phase=runtime_files folder=runtime-file-parent category=unsupported_symlink" {
		t.Fatalf("expected bounded symlink refusal, got %v", err)
	}
	if err := exec.Command("docker", "exec", "-u", "node", id, "node", "-e", `const fs=require('fs');if(fs.readFileSync('/home/node/control','utf8')!=='synthetic-original'||fs.statSync('/home/node/control').uid!==process.getuid())process.exit(2);`).Run(); err != nil {
		t.Fatal("root symlink refusal changed its target")
	}
}

func stateFixtureDocker(t *testing.T, id, user string, args ...string) {
	t.Helper()
	command := append([]string{"exec", "-u", user, id}, args...)
	if err := exec.Command("docker", command...).Run(); err != nil {
		t.Fatal(err)
	}
}

func exerciseRuntimeFileReadOnlyParent(t *testing.T, kind string) {
	t.Helper()
	label := "/read-only-runtime-parent-" + kind
	id := mustStartContainer(t, config.DefaultDevcontainerImage, "devcontainer.local_folder", label)
	stateFixtureDocker(t, id, "node", "node", "-e", `const fs=require('fs');const p='/home/node/locked';fs.mkdirSync(p,{mode:0o700});if(process.argv[1]!=='absent-file')fs.writeFileSync(p+'/settings.json','synthetic-original',{mode:process.argv[1]==='writable-file'?0o600:0o400});fs.chmodSync(p,0o500);`, kind)
	cfg := &config.Config{ContainerLabelKey: "devcontainer.local_folder", ContainerLabelValue: label, ContainerUser: "node", ContainerWorkDir: "/tmp"}
	err := ensureProjectRuntimeAssets(context.Background(), cfg, nil, []ProjectRuntimeFile{{Path: "~/locked/settings.json", Content: "synthetic-replacement"}})
	if kind == "writable-file" {
		if err != nil {
			t.Fatalf("existing writable runtime file was refused: %v", err)
		}
	} else if err == nil || !strings.HasSuffix(err.Error(), "category=permission_denied") {
		t.Fatalf("creation or read-only file update was not refused safely: %v", err)
	}
	stateFixtureDocker(t, id, "node", "node", "-e", `const fs=require('fs');const p='/home/node/locked';const kind=process.argv[1];if((fs.statSync(p).mode&0o777)!==0o500)process.exit(2);if(kind==='absent-file'){if(fs.existsSync(p+'/settings.json'))process.exit(3);}else{const file=p+'/settings.json';const mode=kind==='writable-file'?0o600:0o400;const contents=kind==='writable-file'?'synthetic-replacement':'synthetic-original';if((fs.statSync(file).mode&0o777)!==mode||fs.readFileSync(file,'utf8')!==contents)process.exit(4);}`, kind)
}
