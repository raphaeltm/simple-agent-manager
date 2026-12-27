package cache

import (
	"archive/tar"
	"bytes"
	"context"
	"crypto/md5"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

const (
	nodeToken  = "node-callback-token"
	linkSecret = "X-Amz-Signature=do-not-log-this"
	labelKey   = "devcontainer.local_folder"
	labelValue = "/workspace/repo"
)

var testScope = Scope{WorkspaceID: "ws-1", ProjectID: "proj-1", Repository: "octo/repo"}

type tarEntry struct {
	name string
	data []byte
	kind byte
}

type testImage struct {
	digest  string
	diffIDs []string
	files   []string
	entries []tarEntry
}

// newTestImage builds the files `docker save` writes for one image.
func newTestImage(inlineCache bool, layers ...string) testImage {
	var image testImage
	blob := func(data []byte) string {
		sum := sha256.Sum256(data)
		digest := hex.EncodeToString(sum[:])
		image.entries = append(image.entries, tarEntry{name: "blobs/sha256/" + digest, data: data})
		return digest
	}
	var layerRefs []map[string]any
	for _, layer := range layers {
		digest := "sha256:" + blob([]byte(layer))
		image.diffIDs = append(image.diffIDs, digest)
		image.files = append(image.files, blobName(digest))
		layerRefs = append(layerRefs, map[string]any{"digest": digest, "size": len(layer)})
	}
	imageConfig := map[string]any{"rootfs": map[string]any{"type": "layers", "diff_ids": image.diffIDs}}
	if inlineCache {
		imageConfig["moby.buildkit.cache.v0"] = "eyJsYXllcnMiOltdfQ=="
	}
	configDigest := blob(mustJSON(imageConfig))
	manifest := blob(mustJSON(map[string]any{
		"schemaVersion": 2, "config": map[string]any{"digest": "sha256:" + configDigest}, "layers": layerRefs,
	}))
	image.digest = "sha256:" + manifest
	image.entries = append(image.entries,
		tarEntry{name: "index.json", data: mustJSON(map[string]any{"schemaVersion": 2, "manifests": []any{map[string]any{"digest": image.digest}}})},
		tarEntry{name: "manifest.json", data: mustJSON([]any{map[string]any{"Config": "blobs/sha256/" + configDigest, "Layers": image.files}})},
		tarEntry{name: "oci-layout", data: []byte(`{"imageLayoutVersion":"1.0.0"}`)},
	)
	return image
}

func (i testImage) archive() []byte { return tarOf(i.entries) }

func tarOf(entries []tarEntry) []byte {
	var buffer bytes.Buffer
	writer := tar.NewWriter(&buffer)
	_ = writer.WriteHeader(&tar.Header{Name: "blobs/", Typeflag: tar.TypeDir, Mode: 0o755})
	_ = writer.WriteHeader(&tar.Header{Name: "blobs/sha256/", Typeflag: tar.TypeDir, Mode: 0o755})
	for _, entry := range entries {
		kind := entry.kind
		if kind == 0 {
			kind = tar.TypeReg
		}
		header := &tar.Header{Name: entry.name, Typeflag: kind, Mode: 0o644, Size: int64(len(entry.data))}
		if kind == tar.TypeSymlink {
			header.Linkname, header.Size = string(entry.data), 0
		}
		if err := writer.WriteHeader(header); err != nil {
			panic(err)
		}
		if kind == tar.TypeReg {
			_, _ = writer.Write(entry.data)
		}
	}
	_ = writer.Close()
	return buffer.Bytes()
}

// sparseSize is far above any test archive, and small enough to be harmless if it is ever unpacked.
const sparseSize = 64 << 20

// sparseEntry is a tar entry of a few hundred bytes that unpacks to size bytes of zeros. The tar
// writer cannot produce one, so the PAX records are written by hand.
func sparseEntry(name string, size int64) []byte {
	var records string
	for _, record := range []string{
		"GNU.sparse.major=0", "GNU.sparse.minor=1", "GNU.sparse.name=" + name,
		fmt.Sprintf("GNU.sparse.size=%d", size), "GNU.sparse.numblocks=0", "GNU.sparse.map=",
	} {
		length := len(record) + 3 // the space, the newline and at least one digit
		for len(fmt.Sprint(length))+len(record)+2 != length {
			length++
		}
		records += fmt.Sprintf("%d %s\n", length, record)
	}
	block := func(name string, kind byte, body string) []byte {
		header := make([]byte, 512, 1024)
		copy(header, name)
		copy(header[100:], "0000644\x000000000\x000000000\x00")
		copy(header[124:], fmt.Sprintf("%011o\x00", len(body)))
		copy(header[136:], "00000000000\x00        ")
		header[156] = kind
		copy(header[257:], "ustar\x0000")
		sum := 0
		for _, b := range header {
			sum += int(b)
		}
		copy(header[148:], fmt.Sprintf("%06o\x00 ", sum))
		out := append(header, body...)
		return append(out, make([]byte, (512-len(body)%512)%512)...)
	}
	return append(block("PaxHeaders.0/x", tar.TypeXHeader, records), block("GNUSparseFile.0/x", tar.TypeReg, "")...)
}

// sparsePair adds two sparse files that each claim less than the archive's size, but more together.
func sparsePair(archive []byte) []byte {
	size := int64(len(archive))
	zeros := sha256.Sum256(make([]byte, size))
	pair := append(sparseEntry("repositories", size), sparseEntry("blobs/sha256/"+hex.EncodeToString(zeros[:]), size)...)
	return append(pair, archive...)
}

func freeDisk(t *testing.T) int64 {
	t.Helper()
	var stat syscall.Statfs_t
	if err := syscall.Statfs(t.TempDir(), &stat); err != nil {
		t.Fatal(err)
	}
	return int64(stat.Bavail) * int64(stat.Bsize)
}

func mustJSON(value any) []byte {
	data, err := json.Marshal(value)
	if err != nil {
		panic(err)
	}
	return data
}

// fakeBackend is the control plane and the object store. It enforces what the real ones do:
// the node token, the request body, and the exact upload length.
type fakeBackend struct {
	*httptest.Server
	t *testing.T

	mu        sync.Mutex
	object    []byte
	linkCalls []string
	gets      int
	puts      int
	// linkStatus and answer replace the normal link response; transfer replaces the store.
	linkStatus int
	answer     string
	transfer   http.HandlerFunc
}

func newFakeBackend(t *testing.T) *fakeBackend {
	b := &fakeBackend{t: t}
	b.Server = httptest.NewServer(http.HandlerFunc(b.serve))
	t.Cleanup(b.Close)
	return b
}

func etagOf(data []byte) string { return fmt.Sprintf("%q", fmt.Sprintf("%x", md5.Sum(data))) }

func (b *fakeBackend) serve(w http.ResponseWriter, r *http.Request) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if r.URL.Path == "/object" {
		if r.Header.Get("Authorization") != "" {
			b.t.Error("the node token was sent to the object store")
		}
		if b.transfer != nil {
			b.transfer(w, r)
			return
		}
		switch r.Method {
		case http.MethodGet:
			b.gets++
			w.Header().Set("ETag", etagOf(b.object))
			w.Header().Set("Content-Length", fmt.Sprint(len(b.object)))
			_, _ = w.Write(b.object)
		case http.MethodPut:
			b.puts++
			if r.ContentLength <= 0 || len(r.TransferEncoding) != 0 {
				b.t.Errorf("upload length = %d, encoding %v; the signed link needs an exact length", r.ContentLength, r.TransferEncoding)
			}
			b.object, _ = io.ReadAll(r.Body)
			w.Header().Set("ETag", etagOf(b.object))
		}
		return
	}

	action := strings.TrimPrefix(r.URL.Path, "/api/nodes/node-1/workspaces/ws-1/devcontainer-cache/")
	b.linkCalls = append(b.linkCalls, action)
	if r.Method != http.MethodPost || (action != "download-url" && action != "upload-url") {
		b.t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
	}
	if r.Header.Get("Authorization") != "Bearer "+nodeToken {
		b.t.Error("the link request did not use the node token")
	}
	var body struct {
		Architecture string `json:"architecture"`
		SizeBytes    int64  `json:"sizeBytes"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil || body.Architecture == "" || (action == "upload-url") != (body.SizeBytes > 0) {
		b.t.Errorf("%s body is wrong: %+v %v", action, body, err)
	}
	if b.linkStatus != 0 {
		w.WriteHeader(b.linkStatus)
		_, _ = io.WriteString(w, b.URL+"/object?"+linkSecret)
		return
	}
	link := b.URL + "/object?" + linkSecret
	switch {
	case b.answer != "":
		_, _ = io.WriteString(w, b.answer)
	case action == "upload-url":
		_, _ = w.Write(mustJSON(map[string]any{"enabled": true, "uploadUrl": link}))
	case b.object == nil:
		_, _ = io.WriteString(w, `{"enabled":true,"download":null}`)
	default:
		_, _ = w.Write(mustJSON(map[string]any{"enabled": true, "download": map[string]any{
			"url": link, "etag": etagOf(b.object), "sizeBytes": len(b.object),
		}}))
	}
}

func (b *fakeBackend) counts() (gets, puts int, links string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.gets, b.puts, strings.Join(b.linkCalls, ",")
}

func newTestStore(t *testing.T, b *fakeBackend, change func(*Options)) *Store {
	t.Helper()
	opts := Options{
		ControlPlaneURL: b.URL, NodeID: "node-1", NodeToken: func() string { return nodeToken },
		Dir: filepath.Join(t.TempDir(), "cache"), DownloadTimeout: 10 * time.Second, UploadTimeout: 10 * time.Second,
		APITimeout: 5 * time.Second,
	}
	if change != nil {
		change(&opts)
	}
	store := NewStore(opts)
	if store == nil {
		t.Fatal("NewStore returned nil")
	}
	return store
}

// fakeDocker is a `docker` that knows one running devcontainer and its images.
type fakeDocker struct {
	t   *testing.T
	dir string
}

func newFakeDocker(t *testing.T) fakeDocker {
	t.Helper()
	d := fakeDocker{t: t, dir: t.TempDir()}
	bin := t.TempDir()
	script := `#!/bin/sh
echo "$*" >> "` + d.dir + `/log"
for last; do :; done
case "$1" in
  ps) echo c0ffee ;;
  inspect) cat "` + d.dir + `/container-image" ;;
  image) cat "` + d.dir + `/image-$last.json" 2>/dev/null || { echo "No such image: $last" >&2; exit 1; } ;;
  save) cp "` + d.dir + `/archive.tar" "$3" ;;
  *) echo "unexpected docker $1" >&2; exit 1 ;;
esac
`
	if err := os.WriteFile(filepath.Join(bin, "docker"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	return d
}

// run makes the devcontainer use an image. The CLI's own image is named "<name>-uid" and has no
// build cache, as on a real node.
func (d fakeDocker) run(name, id string, image testImage) {
	d.t.Helper()
	d.write("container-image", []byte("|"+name+"-uid\n"))
	d.write("archive.tar", image.archive())
	inspect := func(id string, layers []string) []byte {
		return mustJSON(map[string]any{"id": id, "size": 100, "layers": layers})
	}
	d.write("image-"+name+".json", inspect(id, image.diffIDs))
	d.write("image-"+id+".json", inspect(id, image.diffIDs))
	d.write("image-"+name+"-uid.json", inspect(id+"-uid", append([]string{}, append(image.diffIDs, "sha256:user")...)))
}

func (d fakeDocker) write(name string, data []byte) {
	d.t.Helper()
	if err := os.WriteFile(filepath.Join(d.dir, name), data, 0o600); err != nil {
		d.t.Fatal(err)
	}
}

func (d fakeDocker) exports() int {
	log, _ := os.ReadFile(filepath.Join(d.dir, "log"))
	return strings.Count(string(log), "save ")
}

func captureLogs(t *testing.T) *bytes.Buffer {
	t.Helper()
	var logs bytes.Buffer
	previous := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, &slog.HandlerOptions{Level: slog.LevelDebug})))
	t.Cleanup(func() { slog.SetDefault(previous) })
	return &logs
}

func assertEmptyDir(t *testing.T, store *Store) {
	t.Helper()
	entries, err := os.ReadDir(store.opts.Dir)
	if err != nil && !os.IsNotExist(err) {
		t.Fatal(err)
	}
	if len(entries) != 0 {
		t.Fatalf("cache directory still holds %d entries, first %q", len(entries), entries[0].Name())
	}
}

// A first node saves the image it built, and a second node restores exactly that image.
func TestFirstNodeSavesAndFreshNodeRestores(t *testing.T) {
	logs := captureLogs(t)
	backend := newFakeBackend(t)
	docker := newFakeDocker(t)
	image := newTestImage(true, "base layer", "feature layer")
	docker.run("vsc-repo-features", "sha256:built", image)

	first := newTestStore(t, backend, nil)
	build, err := first.Restore(context.Background(), testScope)
	if err != nil || build == nil || build.Hit() || build.CacheFrom() != "" {
		t.Fatalf("empty store: build=%+v err=%v, want a miss that can be saved", build, err)
	}
	if err := build.Save(context.Background(), labelKey, labelValue); err != nil {
		t.Fatalf("Save: %v", err)
	}
	assertEmptyDir(t, first)

	fresh := newTestStore(t, backend, nil)
	build, err = fresh.Restore(context.Background(), testScope)
	if err != nil || !build.Hit() {
		t.Fatalf("fresh node: hit=%v err=%v", build.Hit(), err)
	}
	wantSuffix := ",digest=" + image.digest
	if from := build.CacheFrom(); !strings.HasPrefix(from, "type=local,src="+fresh.opts.Dir+"/restore-") || !strings.HasSuffix(from, wantSuffix) {
		t.Fatalf("CacheFrom = %q, want a local source ending in %q", from, wantSuffix)
	}
	for _, entry := range image.entries {
		data, err := os.ReadFile(filepath.Join(build.dir, entry.name))
		if err != nil || !bytes.Equal(data, entry.data) {
			t.Fatalf("%s was not restored intact: %v", entry.name, err)
		}
	}
	build.Release()
	if build.CacheFrom() != "" {
		t.Fatal("a released build still names its cache source")
	}
	assertEmptyDir(t, fresh)

	// The fresh node built the same image from it, so there is nothing to upload.
	if err := build.Save(context.Background(), labelKey, labelValue); err != nil {
		t.Fatalf("Save on the fresh node: %v", err)
	}
	if _, puts, _ := backend.counts(); puts != 1 || docker.exports() != 1 {
		t.Fatalf("uploads=%d exports=%d, want 1 of each for an unchanged image", puts, docker.exports())
	}
	// The next workspace on it does not download the image again either.
	build, err = fresh.Restore(context.Background(), testScope)
	if err != nil || !build.Hit() || build.CacheFrom() != "" {
		t.Fatalf("same node: hit=%v from=%q err=%v", build.Hit(), build.CacheFrom(), err)
	}
	if gets, _, _ := backend.counts(); gets != 1 {
		t.Fatalf("downloads = %d, want 1", gets)
	}
	if strings.Contains(logs.String(), "X-Amz") || strings.Contains(logs.String(), nodeToken) {
		t.Fatalf("a link or token was logged:\n%s", logs)
	}
	if !strings.Contains(logs.String(), "Devcontainer cache saved") {
		t.Fatal("no save was logged, so the log check proves nothing")
	}
}

func TestChangedImageReplacesTheStoredOne(t *testing.T) {
	backend := newFakeBackend(t)
	docker := newFakeDocker(t)
	backend.object = newTestImage(true, "old layer").archive()
	updated := newTestImage(true, "new layer")
	docker.run("vsc-repo-features", "sha256:new", updated)

	store := newTestStore(t, backend, nil)
	build, err := store.Restore(context.Background(), testScope)
	if err != nil || !build.Hit() {
		t.Fatalf("Restore: hit=%v err=%v", build.Hit(), err)
	}
	build.Release()
	if err := build.Save(context.Background(), labelKey, labelValue); err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(backend.object, updated.archive()) {
		t.Fatal("the stored image was not replaced by the new one")
	}
}

func TestKnownImageIsFetchedAgainWhenDockerNoLongerHasIt(t *testing.T) {
	backend := newFakeBackend(t)
	docker := newFakeDocker(t)
	docker.run("vsc-repo-features", "sha256:built", newTestImage(true, "layer"))
	store := newTestStore(t, backend, nil)
	build, err := store.Restore(context.Background(), testScope)
	if err != nil {
		t.Fatal(err)
	}
	if err := build.Save(context.Background(), labelKey, labelValue); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(docker.dir, "image-sha256:built.json")); err != nil {
		t.Fatal(err)
	}
	build, err = store.Restore(context.Background(), testScope)
	if err != nil || build.CacheFrom() == "" {
		t.Fatalf("from=%q err=%v, want a new download after the image was pruned", build.CacheFrom(), err)
	}
}

func TestRejectMakesTheNextSaveReplaceTheImage(t *testing.T) {
	backend := newFakeBackend(t)
	docker := newFakeDocker(t)
	image := newTestImage(true, "layer")
	backend.object = image.archive()
	docker.run("vsc-repo-features", "sha256:built", image)
	store := newTestStore(t, backend, nil)
	build, err := store.Restore(context.Background(), testScope)
	if err != nil {
		t.Fatal(err)
	}
	build.Reject()
	assertEmptyDir(t, store)
	if err := build.Save(context.Background(), labelKey, labelValue); err != nil {
		t.Fatal(err)
	}
	if _, puts, _ := backend.counts(); puts != 1 {
		t.Fatalf("uploads = %d, want the rejected image to be replaced", puts)
	}
}

// What the node remembers is only good while the store still has that same image.
func TestTheStoreChangedSinceTheNodeLastLooked(t *testing.T) {
	built := newTestImage(true, "layer")
	newer := newTestImage(true, "newer layer")
	tests := []struct {
		name         string
		object       []byte
		wantErr      bool
		wantDownload bool
	}{
		{name: "expired", object: nil},
		{name: "damaged", object: newTestImage(false, "layer").archive(), wantErr: true},
		{name: "replaced by another node", object: newer.archive(), wantDownload: true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			backend := newFakeBackend(t)
			newFakeDocker(t).run("vsc-repo-features", "sha256:built", built)
			store := newTestStore(t, backend, nil)
			if err := (&Build{store: store, scope: testScope}).Save(context.Background(), labelKey, labelValue); err != nil {
				t.Fatal(err)
			}
			backend.object = tt.object
			build, err := store.Restore(context.Background(), testScope)
			if (err != nil) != tt.wantErr || build == nil || (build.CacheFrom() != "") != tt.wantDownload {
				t.Fatalf("Restore: build=%+v err=%v", build, err)
			}
			if err := build.Save(context.Background(), labelKey, labelValue); err != nil {
				t.Fatal(err)
			}
			if !bytes.Equal(backend.object, built.archive()) {
				t.Fatal("the image this node built was not stored again")
			}
		})
	}
}

// The control plane's tests send and expect the same documents (rule 23).
func TestLinkRequestsMatchTheControlPlaneContract(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "tests", "fixtures", "devcontainer-cache-contract-v1.json"))
	if err != nil {
		t.Fatal(err)
	}
	var contract struct {
		DownloadPath, UploadPath                  string
		DownloadRequest, UploadRequest            map[string]any
		DownloadFound, DownloadEmpty, Upload, Off json.RawMessage
	}
	if err := json.Unmarshal(data, &contract); err != nil {
		t.Fatal(err)
	}
	contract.DownloadRequest["architecture"], contract.UploadRequest["architecture"] = runtime.GOARCH, runtime.GOARCH

	var answer json.RawMessage
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		want := map[string]map[string]any{contract.DownloadPath: contract.DownloadRequest, contract.UploadPath: contract.UploadRequest}[r.URL.Path]
		var got map[string]any
		if err := json.NewDecoder(r.Body).Decode(&got); err != nil || r.Method != http.MethodPost || !reflect.DeepEqual(got, want) {
			t.Errorf("%s %s sent %v, want %v", r.Method, r.URL.Path, got, want)
		}
		_, _ = w.Write(answer)
	}))
	t.Cleanup(server.Close)
	store := NewStore(Options{ControlPlaneURL: server.URL, NodeID: "node-1", NodeToken: func() string { return nodeToken }, Dir: t.TempDir()})

	ctx := context.Background()
	answer = contract.DownloadFound
	if enabled, object, err := store.downloadLink(ctx, testScope); err != nil || !enabled || object == nil || *object != (remoteObject{URL: "<link>", ETag: `"etag-1"`, SizeBytes: 1234}) {
		t.Fatalf("found: %v %+v %v", enabled, object, err)
	}
	answer = contract.DownloadEmpty
	if enabled, object, err := store.downloadLink(ctx, testScope); err != nil || !enabled || object != nil {
		t.Fatalf("empty: %v %+v %v", enabled, object, err)
	}
	answer = contract.Upload
	if enabled, link, err := store.uploadLink(ctx, testScope, 1234); err != nil || !enabled || link != "<link>" {
		t.Fatalf("upload: %v %q %v", enabled, link, err)
	}
	answer = contract.Off
	if enabled, _, err := store.downloadLink(ctx, testScope); err != nil || enabled {
		t.Fatalf("off: %v %v", enabled, err)
	}
	if enabled, _, err := store.uploadLink(ctx, testScope, 1234); err != nil || enabled {
		t.Fatalf("off: %v %v", enabled, err)
	}
}

func TestScopesDoNotShareWhatTheNodeKnows(t *testing.T) {
	backend := newFakeBackend(t)
	docker := newFakeDocker(t)
	docker.run("vsc-repo-features", "sha256:built", newTestImage(true, "layer"))
	store := newTestStore(t, backend, nil)
	other := testScope
	other.ProjectID = "proj-2"
	for _, scope := range []Scope{testScope, other} {
		build := &Build{store: store, scope: scope}
		if err := build.Save(context.Background(), labelKey, labelValue); err != nil {
			t.Fatal(err)
		}
	}
	if _, puts, _ := backend.counts(); puts != 2 {
		t.Fatalf("uploads = %d, want one per project", puts)
	}
}

// Old and unconfigured control planes, and every failure, mean "build without the cache".
func TestRestoreWithoutACache(t *testing.T) {
	stored := newTestImage(true, "layer").archive()
	tests := []struct {
		name    string
		backend func(*fakeBackend)
		options func(*Options)
		wantErr string
	}{
		{name: "control plane without the route", backend: func(b *fakeBackend) { b.linkStatus = 404 }, wantErr: "HTTP 404"},
		{name: "control plane failing", backend: func(b *fakeBackend) { b.linkStatus = 500 }, wantErr: "HTTP 500"},
		{name: "cache off", backend: func(b *fakeBackend) { b.answer = `{"enabled":false}` }},
		{name: "unreadable answer", backend: func(b *fakeBackend) { b.answer = "<html>" }, wantErr: "unreadable answer"},
		{name: "incomplete link", backend: func(b *fakeBackend) { b.answer = `{"enabled":true,"download":{"url":"https://x"}}` }, wantErr: "incomplete"},
		{name: "expired link", backend: func(b *fakeBackend) {
			b.transfer = func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(403) }
		}, wantErr: "HTTP 403"},
		{name: "redirect", backend: func(b *fakeBackend) {
			b.transfer = func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, "/elsewhere", 302) }
		}, wantErr: "HTTP 302"},
		{name: "object replaced after the link", backend: func(b *fakeBackend) {
			b.transfer = func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("ETag", `"other"`)
				w.Header().Set("Content-Length", fmt.Sprint(len(stored)))
				_, _ = w.Write(stored)
			}
		}, wantErr: "changed during the download"},
		{name: "object of another size", backend: func(b *fakeBackend) {
			b.transfer = func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("ETag", etagOf(stored))
				w.Header().Set("Content-Length", fmt.Sprint(len(stored)+512))
				_, _ = w.Write(append(append([]byte{}, stored...), make([]byte, 512)...))
			}
		}, wantErr: "changed during the download"},
		{name: "connection lost", backend: func(b *fakeBackend) {
			b.transfer = func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("ETag", etagOf(stored))
				w.Header().Set("Content-Length", fmt.Sprint(len(stored)))
				_, _ = w.Write(stored[:len(stored)/2])
			}
		}, wantErr: "cache download failed"},
		{name: "too slow", backend: func(b *fakeBackend) {
			b.transfer = func(_ http.ResponseWriter, r *http.Request) { <-r.Context().Done() }
		}, options: func(o *Options) { o.DownloadTimeout = 200 * time.Millisecond }, wantErr: "timed out"},
		{name: "store unreachable", backend: func(b *fakeBackend) {
			b.answer = `{"enabled":true,"download":{"url":"http://127.0.0.1:1/object?` + linkSecret + `","etag":"e","sizeBytes":5}}`
		}, wantErr: "cache download failed: connection refused"},
		{name: "room for the archive but not for Docker's copy", backend: func(b *fakeBackend) {
			b.answer = fmt.Sprintf(`{"enabled":true,"download":{"url":"http://127.0.0.1:1/object","etag":"e","sizeBytes":%d}}`, freeDisk(t)/2)
		}, wantErr: "not enough disk"},
		{name: "disk nearly full", options: func(o *Options) { o.MinFreeBytes = 1 << 60 }, wantErr: "not enough disk"},
		{name: "no node token", options: func(o *Options) { o.NodeToken = func() string { return "" } }, wantErr: "no node callback token"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			logs := captureLogs(t)
			backend := newFakeBackend(t)
			backend.object = stored
			if tt.backend != nil {
				tt.backend(backend)
			}
			store := newTestStore(t, backend, tt.options)
			build, err := store.Restore(context.Background(), testScope)
			if build != nil {
				t.Fatalf("build = %+v, want none", build)
			}
			if tt.wantErr == "" && err != nil || tt.wantErr != "" && (err == nil || !strings.Contains(err.Error(), tt.wantErr)) {
				t.Fatalf("err = %v, want %q", err, tt.wantErr)
			}
			if text := fmt.Sprint(err) + logs.String(); strings.Contains(text, "X-Amz") || strings.Contains(text, "/object") {
				t.Fatalf("the link leaked: %s", text)
			}
			assertEmptyDir(t, store)
			// The rest of provisioning treats a missing build as "no cache".
			if build.Hit() || build.CacheFrom() != "" || build.Save(context.Background(), labelKey, labelValue) != nil {
				t.Fatal("a missing build must do nothing")
			}
			build.Release()
			build.Reject()
		})
	}
}

// Go's tar reader must see the crafted entry as a huge ordinary file, or the case below is empty.
func TestSparseEntryClaimsMoreThanItHolds(t *testing.T) {
	entry := sparseEntry("repositories", sparseSize)
	header, err := tar.NewReader(bytes.NewReader(entry)).Next()
	if err != nil || header.Typeflag != tar.TypeReg || header.Name != "repositories" || header.Size != sparseSize {
		t.Fatalf("header = %+v, %v", header, err)
	}
}

// A damaged or hostile archive is refused before Docker sees it, and the next save replaces it.
func TestRestoreRefusesAnUnusableArchive(t *testing.T) {
	good := newTestImage(true, "layer")
	with := func(change func([]tarEntry) []tarEntry) []byte {
		return tarOf(change(append([]tarEntry{}, good.entries...)))
	}
	tooMany := append(make([]tarEntry, 0, maxArchiveEntries+len(good.entries)), good.entries...)
	for i := len(tooMany); i <= maxArchiveEntries; i++ {
		data := []byte(fmt.Sprint(i))
		sum := sha256.Sum256(data)
		tooMany = append(tooMany, tarEntry{name: "blobs/sha256/" + hex.EncodeToString(sum[:]), data: data})
	}
	tests := map[string][]byte{
		"damaged layer": with(func(e []tarEntry) []tarEntry { e[0].data = []byte("LAYER"); return e }),
		"cut short":     good.archive()[:2100],
		"not a tar":     bytes.Repeat([]byte("x"), 2048),
		"extra file":    with(func(e []tarEntry) []tarEntry { return append(e, tarEntry{name: "extra"}) }),
		"path outside":  with(func(e []tarEntry) []tarEntry { return append(e, tarEntry{name: "../../escape"}) }),
		"symlink": with(func(e []tarEntry) []tarEntry {
			return append(e, tarEntry{name: "repositories", data: []byte("/etc/passwd"), kind: tar.TypeSymlink})
		}),
		"file twice":     with(func(e []tarEntry) []tarEntry { return append(e, e[0]) }),
		"too many files": tarOf(tooMany),
		// The layer is gone, so BuildKit would keep asking for it.
		"layer missing": with(func(e []tarEntry) []tarEntry { return e[1:] }),
		"layer not listed": with(func(e []tarEntry) []tarEntry {
			e[4].data = mustJSON([]any{map[string]any{"Config": e[1].name}})
			return e
		}),
		"two images": with(func(e []tarEntry) []tarEntry {
			image := map[string]any{"Config": e[1].name, "Layers": good.files}
			e[4].data = mustJSON([]any{image, image})
			return e
		}),
		"sparse files":   sparsePair(good.archive()),
		"sparse file":    append(sparseEntry("repositories", sparseSize), good.archive()...),
		"no index":       with(func(e []tarEntry) []tarEntry { return append(e[:3:3], e[4:]...) }),
		"no build cache": newTestImage(false, "layer").archive(),
		"no layers":      newTestImage(true).archive(),
	}
	for name, archive := range tests {
		t.Run(name, func(t *testing.T) {
			backend := newFakeBackend(t)
			backend.object = archive
			docker := newFakeDocker(t)
			docker.run("vsc-repo-features", "sha256:built", good)
			store := newTestStore(t, backend, nil)
			build, err := store.Restore(context.Background(), testScope)
			if err == nil || !strings.Contains(err.Error(), errUnusableArchive.Error()) {
				t.Fatalf("err = %v, want %v", err, errUnusableArchive)
			}
			if build == nil || build.Hit() || build.CacheFrom() != "" {
				t.Fatalf("build = %+v, want one that can only save", build)
			}
			assertEmptyDir(t, store)
			if err := build.Save(context.Background(), labelKey, labelValue); err != nil {
				t.Fatal(err)
			}
			if !bytes.Equal(backend.object, good.archive()) {
				t.Fatal("the unusable archive was not replaced")
			}
		})
	}
}

func TestSaveGivesUpQuietly(t *testing.T) {
	tests := []struct {
		name        string
		image       testImage
		backend     func(*fakeBackend)
		options     func(*Options)
		wantErr     string
		wantExports int // after two saves: 1 when the image is remembered as not storable
	}{
		{name: "image without a build cache", image: newTestImage(false, "layer"), wantExports: 1},
		{name: "image too large for the control plane", image: newTestImage(true, "layer"),
			backend: func(b *fakeBackend) { b.linkStatus = 400 }, wantErr: "refused", wantExports: 1},
		{name: "control plane failing", image: newTestImage(true, "layer"),
			backend: func(b *fakeBackend) { b.linkStatus = 503 }, wantErr: "HTTP 503", wantExports: 2},
		{name: "store refusing", image: newTestImage(true, "layer"), backend: func(b *fakeBackend) {
			b.transfer = func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(403) }
		}, wantErr: "HTTP 403", wantExports: 2},
		{name: "disk nearly full", image: newTestImage(true, "layer"),
			options: func(o *Options) { o.MinFreeBytes = 1 << 60 }, wantErr: "not enough disk", wantExports: 0},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			logs := captureLogs(t)
			backend := newFakeBackend(t)
			if tt.backend != nil {
				tt.backend(backend)
			}
			docker := newFakeDocker(t)
			docker.run("vsc-repo-features", "sha256:built", tt.image)
			store := newTestStore(t, backend, tt.options)
			build := &Build{store: store, scope: testScope}
			first := build.Save(context.Background(), labelKey, labelValue)
			if tt.wantErr == "" && first != nil || tt.wantErr != "" && (first == nil || !strings.Contains(first.Error(), tt.wantErr)) {
				t.Fatalf("err = %v, want %q", first, tt.wantErr)
			}
			_ = build.Save(context.Background(), labelKey, labelValue)
			if got := docker.exports(); got != tt.wantExports {
				t.Fatalf("exports = %d, want %d", got, tt.wantExports)
			}
			if _, puts, _ := backend.counts(); puts != 0 {
				t.Fatalf("uploads = %d, want 0", puts)
			}
			if text := fmt.Sprint(first) + logs.String(); strings.Contains(text, "X-Amz") {
				t.Fatalf("the link leaked: %s", text)
			}
			assertEmptyDir(t, store)
		})
	}
}

func TestSaveStoresOnlyAnImageTheCLIBuilt(t *testing.T) {
	image := newTestImage(true, "layer")
	tests := []struct {
		name      string
		container string // the image the container runs
		missing   string // an image Docker does not have
		compose   string // the container's Docker Compose project
		want      bool
	}{
		{name: "built image", container: "vsc-repo", want: true},
		{name: "image derived for the user", container: "vsc-repo-uid", want: true},
		{name: "derived from an image the CLI did not build", container: "vsc-repo-uid", missing: "vsc-repo"},
		{name: "Docker Compose devcontainer", container: "vsc-repo-uid", compose: "repo_devcontainer"},
		{name: "public image used as it is", container: "example.com/public:1"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			backend := newFakeBackend(t)
			docker := newFakeDocker(t)
			docker.run("vsc-repo", "sha256:built", image)
			docker.write("container-image", []byte(tt.compose+"|"+tt.container+"\n"))
			if tt.missing != "" {
				if err := os.Remove(filepath.Join(docker.dir, "image-"+tt.missing+".json")); err != nil {
					t.Fatal(err)
				}
			}
			build := &Build{store: newTestStore(t, backend, nil), scope: testScope}
			if err := build.Save(context.Background(), labelKey, labelValue); err != nil {
				t.Fatal(err)
			}
			if stored := bytes.Equal(backend.object, image.archive()); stored != tt.want || (docker.exports() == 1) != tt.want {
				t.Fatalf("stored=%v exports=%d, want stored=%v", stored, docker.exports(), tt.want)
			}
		})
	}
}

func TestSavesRunOneAtATime(t *testing.T) {
	backend := newFakeBackend(t)
	newFakeDocker(t).run("vsc-repo-features", "sha256:built", newTestImage(true, "layer"))
	store := newTestStore(t, backend, func(o *Options) { o.UploadTimeout = 200 * time.Millisecond })
	store.saveSlot <- struct{}{}
	build := &Build{store: store, scope: testScope}
	if err := build.Save(context.Background(), labelKey, labelValue); err == nil || !strings.Contains(err.Error(), "still running") {
		t.Fatalf("err = %v, want the second save to give up", err)
	}
	<-store.saveSlot
	store.opts.UploadTimeout = 10 * time.Second
	if err := build.Save(context.Background(), labelKey, labelValue); err != nil {
		t.Fatalf("Save after the slot was freed: %v", err)
	}
}

func TestRestoreRemovesArchivesOfAnEarlierProcess(t *testing.T) {
	backend := newFakeBackend(t)
	store := newTestStore(t, backend, nil)
	for _, name := range []string{"restore-old/blobs", "save-old", "unrelated"} {
		if err := os.MkdirAll(filepath.Join(store.opts.Dir, name), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := store.Restore(context.Background(), testScope); err != nil {
		t.Fatal(err)
	}
	entries, err := os.ReadDir(store.opts.Dir)
	if err != nil || len(entries) != 1 || entries[0].Name() != "unrelated" {
		t.Fatalf("entries = %v err = %v, want only the unrelated one", entries, err)
	}
}

func TestNewStoreNeedsAControlPlane(t *testing.T) {
	store := NewStore(Options{NodeID: "node-1", Dir: "/tmp/x", NodeToken: func() string { return "" }})
	if store != nil {
		t.Fatal("a store without a control plane must be nil")
	}
	if build, err := store.Restore(context.Background(), testScope); build != nil || err != nil {
		t.Fatalf("nil store: build=%v err=%v", build, err)
	}
}
