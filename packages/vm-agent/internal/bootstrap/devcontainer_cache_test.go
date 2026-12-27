package bootstrap

import (
	"archive/tar"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/bootlog"
	"github.com/workspace/vm-agent/internal/cache"
	"github.com/workspace/vm-agent/internal/config"
)

// cacheNode is a node with a fake docker and devcontainer CLI, and a control plane that stores
// one devcontainer image.
type cacheNode struct {
	cfg      *config.Config
	store    *cache.Store
	cacheDir string
	state    string // files the fake commands read and write
	uploads  chan []byte
	links    atomic.Int32
	off      bool // the control plane says the cache is turned off
	deadline time.Duration
}

// newCacheNode installs a fake devcontainer CLI running upScript for `devcontainer up`. It sees
// $STATE, and $CACHED is set when the build got a stored image.
func newCacheNode(t *testing.T, upScript string) *cacheNode {
	t.Helper()
	n := &cacheNode{state: t.TempDir(), cacheDir: filepath.Join(t.TempDir(), "cache"), uploads: make(chan []byte, 4), deadline: 20 * time.Second}
	stored := savedImage("stored layer")
	var server *httptest.Server
	server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/devcontainer-cache/download-url"):
			n.links.Add(1)
			if n.off {
				_, _ = io.WriteString(w, `{"enabled":false}`)
				return
			}
			_, _ = fmt.Fprintf(w, `{"enabled":true,"download":{"url":"%s/object","etag":"\"v1\"","sizeBytes":%d}}`, server.URL, len(stored))
		case strings.HasSuffix(r.URL.Path, "/devcontainer-cache/upload-url"):
			_, _ = fmt.Fprintf(w, `{"enabled":true,"uploadUrl":"%s/object"}`, server.URL)
		case r.URL.Path == "/object" && r.Method == http.MethodGet:
			w.Header().Set("ETag", `"v1"`)
			w.Header().Set("Content-Length", fmt.Sprint(len(stored)))
			_, _ = w.Write(stored)
		case r.URL.Path == "/object":
			body, _ := io.ReadAll(r.Body)
			w.Header().Set("ETag", `"v2"`)
			n.uploads <- body
		default:
			_, _ = io.WriteString(w, `{"status":"running"}`)
		}
	}))
	t.Cleanup(server.Close)

	bin := t.TempDir()
	write := func(path, content string, mode os.FileMode) {
		if err := os.WriteFile(path, []byte(content), mode); err != nil {
			t.Fatal(err)
		}
	}
	write(filepath.Join(bin, "devcontainer"), `#!/bin/sh
STATE='`+n.state+`'
[ "$1" = up ] || exit 0
echo "$*" >> "$STATE/up"
CACHED=; source=
for arg; do case "$arg" in type=local,*) CACHED=1; source=${arg#type=local,src=}; source=${source%,digest=*};; esac; done
if [ -n "$CACHED" ] && [ ! -f "$source/index.json" ]; then echo "the stored image is not there" >&2; exit 9; fi
`+upScript, 0o755)
	write(filepath.Join(bin, "docker"), `#!/bin/sh
STATE='`+n.state+`'
case "$1" in
  ps) [ -f "$STATE/docker-down" ] && exit 1
    case "$*" in *-aq*) cat "$STATE/created" 2>/dev/null ;; *) cat "$STATE/running" 2>/dev/null ;; esac ;;
  inspect) echo '|vsc-repo-features-uid' ;;
  image) cat "$STATE/image.json" ;;
  save) cp "$STATE/built.tar" "$3" ;;
esac
exit 0
`, 0o755)
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	n.setBuiltImage(t, "built layer")

	workspace := t.TempDir()
	write(filepath.Join(workspace, ".devcontainer.json"), `{"image":"test-image"}`, 0o600)
	n.cfg = &config.Config{
		WorkspaceID: "ws-1", NodeID: "node-1", ControlPlaneURL: server.URL, CallbackToken: "workspace-token",
		WorkspaceDir: workspace, ContainerLabelKey: "devcontainer.local_folder", ContainerLabelValue: workspace,
		DefaultDevcontainerConfigPath: filepath.Join(t.TempDir(), "default.json"), DefaultDevcontainerImage: "default-image",
	}
	n.store = cache.NewStore(cache.Options{
		ControlPlaneURL: server.URL, NodeID: "node-1", NodeToken: func() string { return "node-token" }, Dir: n.cacheDir,
	})
	return n
}

// setBuiltImage chooses the image that the fake devcontainer CLI builds.
func (n *cacheNode) setBuiltImage(t *testing.T, layer string) {
	t.Helper()
	inspect := fmt.Sprintf(`{"id":"sha256:built","size":10,"layers":["sha256:%x"]}`, sha256.Sum256([]byte(layer)))
	for name, data := range map[string][]byte{"built.tar": savedImage(layer), "image.json": []byte(inspect)} {
		if err := os.WriteFile(filepath.Join(n.state, name), data, 0o600); err != nil {
			t.Fatal(err)
		}
	}
}

// savedImage is a minimal `docker save` archive with BuildKit's inline cache.
func savedImage(layer string) []byte {
	var out bytes.Buffer
	archive := tar.NewWriter(&out)
	add := func(name string, data []byte) {
		_ = archive.WriteHeader(&tar.Header{Name: name, Typeflag: tar.TypeReg, Mode: 0o644, Size: int64(len(data))})
		_, _ = archive.Write(data)
	}
	blob := func(data []byte) string {
		sum := sha256.Sum256(data)
		digest := hex.EncodeToString(sum[:])
		add("blobs/sha256/"+digest, data)
		return digest
	}
	diffID := blob([]byte(layer))
	imageConfig := blob([]byte(`{"rootfs":{"diff_ids":["sha256:` + diffID + `"]},"moby.buildkit.cache.v0":"e30="}`))
	manifest := blob([]byte(`{"config":{"digest":"sha256:` + imageConfig + `"}}`))
	add("index.json", []byte(`{"manifests":[{"digest":"sha256:`+manifest+`"}]}`))
	add("manifest.json", []byte(`[{"Config":"blobs/sha256/`+imageConfig+`","Layers":["blobs/sha256/`+diffID+`"]}]`))
	_ = archive.Close()
	return out.Bytes()
}

func (n *cacheNode) prepare(t *testing.T, change func(*ProvisionState)) (recovery bool, phases string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), n.deadline)
	defer cancel()
	state := ProvisionState{DevcontainerCache: n.store}
	if change != nil {
		change(&state)
	}
	reporter := bootlog.New("", n.cfg.WorkspaceID)
	var seen []string
	reporter.SetPhaseObserver(func(phase, status string) {
		if phase == "devcontainer_cache" {
			seen = append(seen, status)
		}
	})
	recovery, err := PrepareWorkspace(ctx, n.cfg, state, reporter)
	if err != nil {
		t.Fatalf("PrepareWorkspace: %v", err)
	}
	return recovery, strings.Join(seen, ",")
}

// builds returns, per `devcontainer up`, whether it was given the stored image.
func (n *cacheNode) builds(t *testing.T) []bool {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(n.state, "up"))
	if err != nil {
		t.Fatal(err)
	}
	var cached []bool
	for _, line := range strings.Split(strings.TrimSpace(string(data)), "\n") {
		cached = append(cached, strings.Contains(line, "--cache-from type=local,src="+n.cacheDir))
	}
	return cached
}

func (n *cacheNode) waitForUpload(t *testing.T) []byte {
	t.Helper()
	select {
	case body := <-n.uploads:
		return body
	case <-time.After(10 * time.Second):
		t.Fatal("the built image was not stored")
		return nil
	}
}

func (n *cacheNode) assertNoUpload(t *testing.T) {
	t.Helper()
	select {
	case <-n.uploads:
		t.Fatal("an image was stored")
	case <-time.After(300 * time.Millisecond):
	}
}

func assertNoRestoredFiles(t *testing.T, dir string) {
	t.Helper()
	left, err := filepath.Glob(filepath.Join(dir, "restore-*"))
	if err != nil || len(left) != 0 {
		t.Fatalf("restored files were left on disk: %v %v", left, err)
	}
}

func TestWorkspaceBuildsFromTheStoredImageAndStoresTheResult(t *testing.T) {
	n := newCacheNode(t, `echo c1 > "$STATE/running"; echo c1 > "$STATE/created"`)
	recovery, phases := n.prepare(t, nil)
	if recovery || phases != "started,completed" {
		t.Fatalf("recovery=%v cache phases=%q", recovery, phases)
	}
	if got := fmt.Sprint(n.builds(t)); got != "[true]" {
		t.Fatalf("builds with the stored image = %s, want one build using it", got)
	}
	assertNoRestoredFiles(t, n.cacheDir)
	if !bytes.Equal(n.waitForUpload(t), savedImage("built layer")) {
		t.Fatal("the stored bytes are not the built image")
	}
}

func TestFailedBuildIsRetriedOnceWithoutTheStoredImage(t *testing.T) {
	n := newCacheNode(t, `[ -n "$CACHED" ] && { echo "cache import failed" >&2; exit 1; }
echo c1 > "$STATE/running"; echo c1 > "$STATE/created"`)
	// The retry builds the same layers, and the rejected object must still be replaced.
	n.setBuiltImage(t, "stored layer")
	if recovery, _ := n.prepare(t, nil); recovery {
		t.Fatal("a bad stored image cost the workspace its own devcontainer")
	}
	if got := fmt.Sprint(n.builds(t)); got != "[true false]" {
		t.Fatalf("builds with the stored image = %s, want [true false]", got)
	}
	assertNoRestoredFiles(t, n.cacheDir)
	n.waitForUpload(t)
}

// An image that stalls the build would otherwise keep every later workspace on the default image.
// All builds share the provisioning deadline, so a stalled one must leave time for the next.
func TestStalledBuildsLeaveTimeForTheNextStep(t *testing.T) {
	created := `echo c1 > "$STATE/running"; echo c1 > "$STATE/created"`
	tests := []struct {
		name         string
		script       string
		buildTimeout time.Duration
		wantRecovery bool
		wantBuilds   string
	}{
		{"stored image stalls", `[ -n "$CACHED" ] && exec sleep 60`, 0, false, "[true false]"},
		{"stored image stalls, short build timeout", `[ -n "$CACHED" ] && exec sleep 60`, time.Second, false, "[true false]"},
		{"every build of the repo stalls", `case "$*" in *default-ws-1.json*) ;; *) exec sleep 60 ;; esac`, time.Hour, true, "[true false false]"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			n := newCacheNode(t, tt.script+"\n"+created)
			n.cfg.DevcontainerBuildTimeout = tt.buildTimeout
			n.deadline = 9 * time.Second
			if recovery, _ := n.prepare(t, nil); recovery != tt.wantRecovery {
				t.Fatalf("default image used = %v, want %v", recovery, tt.wantRecovery)
			}
			if got := fmt.Sprint(n.builds(t)); got != tt.wantBuilds {
				t.Fatalf("builds with the stored image = %s, want %s", got, tt.wantBuilds)
			}
			if !tt.wantRecovery {
				n.waitForUpload(t)
			}
		})
	}
}

func TestNoRetryWhenTheStoredImageIsNotTheCause(t *testing.T) {
	// The container exists, so the image was built and the repo's own setup failed or stalled.
	tests := []struct{ name, script string }{
		{"repo setup failed", `[ -n "$CACHED" ] && { echo c1 > "$STATE/created"; exit 1; }`},
		{"repo setup timed out", `[ -n "$CACHED" ] && { echo c1 > "$STATE/created"; exec sleep 5; }`},
		{"docker cannot tell", `rm -f "$STATE/docker-down"; [ -n "$CACHED" ] && { touch "$STATE/docker-down"; exit 1; }`},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			n := newCacheNode(t, tt.script+`
echo c2 > "$STATE/running"`)
			n.cfg.DevcontainerBuildTimeout = time.Second
			recovery, _ := n.prepare(t, nil)
			if !recovery {
				t.Fatal("want the default image after the repo's own config failed")
			}
			data, _ := os.ReadFile(filepath.Join(n.state, "up"))
			lines := strings.Split(strings.TrimSpace(string(data)), "\n")
			if len(lines) != 2 || !strings.Contains(lines[1], defaultDevcontainerConfigPathFor(n.cfg)) {
				t.Fatalf("want one repo build and then the default image, got:\n%s", data)
			}
			assertNoRestoredFiles(t, n.cacheDir)
			n.assertNoUpload(t) // The default image is not this repo's image.
		})
	}
}

func TestCacheIsSkippedWhenNothingWillBeBuilt(t *testing.T) {
	run := `echo c1 > "$STATE/running"; echo c1 > "$STATE/created"`
	t.Run("lightweight workspace", func(t *testing.T) {
		n := newCacheNode(t, run)
		if _, phases := n.prepare(t, func(s *ProvisionState) { s.Lightweight = true }); phases != "" || n.links.Load() != 0 {
			t.Fatalf("phases=%q link requests=%d, want none", phases, n.links.Load())
		}
	})
	t.Run("repository without a devcontainer", func(t *testing.T) {
		n := newCacheNode(t, run)
		if err := os.Remove(filepath.Join(n.cfg.WorkspaceDir, ".devcontainer.json")); err != nil {
			t.Fatal(err)
		}
		if _, phases := n.prepare(t, nil); phases != "" || n.links.Load() != 0 {
			t.Fatalf("phases=%q link requests=%d, want none", phases, n.links.Load())
		}
	})
	// The CLI starts an existing container again, running or not, instead of building an image.
	t.Run("container already exists", func(t *testing.T) {
		n := newCacheNode(t, run)
		if err := os.WriteFile(filepath.Join(n.state, "created"), []byte("c1\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, phases := n.prepare(t, nil); phases != "" || n.links.Load() != 0 {
			t.Fatalf("phases=%q link requests=%d, want none", phases, n.links.Load())
		}
		n.assertNoUpload(t)
	})
	t.Run("cache turned off in the control plane", func(t *testing.T) {
		n := newCacheNode(t, run)
		n.off = true
		if _, phases := n.prepare(t, nil); phases != "started,completed" {
			t.Fatalf("phases=%q", phases)
		}
		if got := fmt.Sprint(n.builds(t)); got != "[false]" {
			t.Fatalf("builds = %s, want one plain build", got)
		}
		n.assertNoUpload(t)
	})
	t.Run("cache off on this node", func(t *testing.T) {
		n := newCacheNode(t, run)
		if _, phases := n.prepare(t, func(s *ProvisionState) { s.DevcontainerCache = nil }); phases != "" || n.links.Load() != 0 {
			t.Fatalf("phases=%q link requests=%d, want none", phases, n.links.Load())
		}
		if got := fmt.Sprint(n.builds(t)); got != "[false]" {
			t.Fatalf("builds = %s, want one plain build", got)
		}
		n.assertNoUpload(t)
	})
}

// The override config must stay free of cache settings: the image source is a CLI argument.
func TestOverrideConfigCarriesNoCacheSource(t *testing.T) {
	path, err := writeCredentialOverrideConfig("/tmp/helper")
	if err != nil {
		t.Fatal(err)
	}
	defer os.Remove(path)
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var override map[string]any
	if err := json.Unmarshal(data, &override); err != nil {
		t.Fatal(err)
	}
	if override["cacheFrom"] != nil || override["mounts"] == nil {
		t.Fatalf("override = %v, want mounts and no cacheFrom", override)
	}
}
