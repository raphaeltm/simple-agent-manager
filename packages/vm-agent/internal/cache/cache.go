// Package cache keeps a repository's built devcontainer image in object storage, so a
// fresh node can build the same devcontainer from cached layers.
//
// The control plane hands out short-lived links to one object per project, workspace owner,
// repository, devcontainer config and CPU type. The bytes go directly between this node and the store.
// Everything here is best effort: a caller that gets an error builds without the cache.
//
// A link is a credential. Nothing in this package logs one or puts one in an error.
package cache

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/workspace/vm-agent/internal/config"
)

const (
	restoreDirPrefix = "restore-"
	saveDirPrefix    = "save-"

	// restoreDiskFactor is the free space a restore needs, as a multiple of the archive: the
	// unpacked archive, plus the layers Docker writes while it imports them.
	restoreDiskFactor = 3
)

// Options configures a Store.
type Options struct {
	ControlPlaneURL string
	NodeID          string
	// NodeToken returns the node's current callback token. The workspace's token must not be
	// used: processes inside the devcontainer can read it, and could replace the image later
	// workspaces start from.
	NodeToken func() string
	// Dir holds unpacked and outgoing archives. The Store owns everything in it. It is not the
	// transferscratch area: that one reclaims files by age and byte budget, and an unpacked image
	// must stay whole until its build ends.
	Dir             string
	DownloadTimeout time.Duration
	UploadTimeout   time.Duration
	// MinFreeBytes is left free on the disk after an archive is written.
	MinFreeBytes int64
	APITimeout   time.Duration
	// ResponseHeaderTimeout is how long the object store may take to answer once a transfer is sent.
	ResponseHeaderTimeout time.Duration
}

// Store restores and saves devcontainer images for one node.
type Store struct {
	opts     Options
	api      *http.Client
	download *http.Client
	upload   *http.Client
	sweep    sync.Once
	// saveSlot admits one save at a time: each one writes an archive to disk.
	saveSlot chan struct{}

	mu sync.Mutex
	// known is the stored image last seen per scope, so an unchanged one is not moved again.
	known map[string]storedImage
	// notCacheable holds local image IDs that cannot be stored (no cache metadata, too large).
	notCacheable map[string]bool
}

type storedImage struct {
	etag    string
	layers  string
	imageID string
}

// Scope names what an image was built from.
type Scope struct {
	WorkspaceID string
	ProjectID   string
	Repository  string
	ConfigName  string
}

func (s Scope) key() string {
	return strings.Join([]string{s.ProjectID, s.Repository, s.ConfigName}, "\x00")
}

// NewStore returns nil when the node has no control plane to ask for links. A nil Store
// restores and saves nothing.
func NewStore(opts Options) *Store {
	if opts.ControlPlaneURL == "" || opts.NodeID == "" || opts.NodeToken == nil || opts.Dir == "" {
		return nil
	}
	if opts.DownloadTimeout <= 0 {
		opts.DownloadTimeout = config.DefaultDevcontainerCacheDownloadTimeout
	}
	if opts.UploadTimeout <= 0 {
		opts.UploadTimeout = config.DefaultDevcontainerCachePushTimeout
	}
	return &Store{
		opts:         opts,
		api:          config.NewControlPlaneClient(opts.APITimeout),
		download:     newTransferClient(opts.DownloadTimeout, opts.ResponseHeaderTimeout),
		upload:       newTransferClient(opts.UploadTimeout, opts.ResponseHeaderTimeout),
		saveSlot:     make(chan struct{}, 1),
		known:        map[string]storedImage{},
		notCacheable: map[string]bool{},
	}
}

// Build is the cache for one devcontainer build. A nil Build has no cache and saves nothing.
type Build struct {
	store     *Store
	scope     Scope
	dir       string
	cacheFrom string
	hit       bool
}

// Restore fetches the stored image for a scope. It returns nil when the cache is off or cannot
// be reached, and a Build without a cache source when nothing usable is stored yet.
func (s *Store) Restore(ctx context.Context, scope Scope) (*Build, error) {
	if s == nil {
		return nil, nil
	}
	s.sweep.Do(s.removeLeftovers)

	ctx, cancel := context.WithTimeout(ctx, s.opts.DownloadTimeout)
	defer cancel()
	enabled, object, err := s.downloadLink(ctx, scope)
	if err != nil || !enabled {
		return nil, err
	}
	build := &Build{store: s, scope: scope}
	if object == nil {
		s.forget(scope)
		return build, nil
	}
	if known, ok := s.lookup(scope); ok && known.etag == object.ETag && imageExists(ctx, known.imageID) {
		// This node built or restored exactly this image, so Docker already has its layers.
		build.hit = true
		slog.Info("Devcontainer cache image is already on this node", "workspaceId", scope.WorkspaceID)
		return build, nil
	}
	if err := s.requireFreeSpace(object.SizeBytes, restoreDiskFactor); err != nil {
		return nil, err
	}

	dir, err := os.MkdirTemp(s.opts.Dir, restoreDirPrefix)
	if err != nil {
		return nil, fmt.Errorf("create cache directory: %w", err)
	}
	start := time.Now()
	archive, err := s.fetchArchive(ctx, object, dir)
	if err != nil {
		removeTree(dir)
		if errors.Is(err, errUnusableArchive) {
			// Whatever is stored cannot be used, so the next save must replace it.
			s.forget(scope)
			return build, err
		}
		return nil, err
	}
	s.remember(scope, storedImage{etag: object.ETag, layers: archive.layers})
	build.dir = dir
	build.hit = true
	build.cacheFrom = fmt.Sprintf("type=local,src=%s,digest=%s", dir, archive.digest)
	slog.Info("Devcontainer cache restored", "workspaceId", scope.WorkspaceID,
		"bytes", object.SizeBytes, "duration", time.Since(start).Round(time.Millisecond))
	return build, nil
}

// Hit reports whether this node now holds the stored image's layers.
func (b *Build) Hit() bool { return b != nil && b.hit }

// CacheFrom is the BuildKit cache source for `devcontainer up --cache-from`, or "".
func (b *Build) CacheFrom() string {
	if b == nil {
		return ""
	}
	return b.cacheFrom
}

// Dir is the folder holding the unpacked archive the cache source reads, or "".
func (b *Build) Dir() string {
	if b == nil {
		return ""
	}
	return b.dir
}

// Release deletes the unpacked archive. Docker has imported what it needs once the build ends.
func (b *Build) Release() {
	if b == nil || b.dir == "" {
		return
	}
	removeTree(b.dir)
	b.dir, b.cacheFrom = "", ""
}

// Reject records that a build failed with the restored image, so the next save replaces it.
func (b *Build) Reject() {
	if b == nil {
		return
	}
	b.Release()
	b.store.forget(b.scope)
}

// Save stores the image of the devcontainer with the given label, unless the store already has
// it. It is meant for a background goroutine: it waits for another save for at most the upload
// timeout, and then has the same time for its own work.
func (b *Build) Save(ctx context.Context, labelKey, labelValue string) error {
	if b == nil {
		return nil
	}
	s := b.store
	if err := s.takeSaveSlot(ctx); err != nil {
		return err
	}
	defer func() { <-s.saveSlot }()
	ctx, cancel := context.WithTimeout(ctx, s.opts.UploadTimeout)
	defer cancel()

	image, err := builtImage(ctx, labelKey, labelValue)
	if err != nil {
		return err
	}
	if image == nil {
		slog.Info("Devcontainer has no built image to store", "workspaceId", b.scope.WorkspaceID)
		return nil
	}
	if known, ok := s.lookup(b.scope); ok && known.layers == image.layers {
		known.imageID = image.id
		s.remember(b.scope, known)
		slog.Info("Devcontainer cache is up to date", "workspaceId", b.scope.WorkspaceID)
		return nil
	}
	if s.isNotCacheable(image.id) {
		slog.Info("Devcontainer image cannot be stored", "workspaceId", b.scope.WorkspaceID)
		return nil
	}
	if err := s.requireFreeSpace(image.sizeBytes, 1); err != nil {
		return err
	}
	return s.saveImage(ctx, b.scope, *image)
}

func (s *Store) takeSaveSlot(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, s.opts.UploadTimeout)
	defer cancel()
	select {
	case s.saveSlot <- struct{}{}:
		return nil
	case <-ctx.Done():
		return fmt.Errorf("another cache save is still running: %w", ctx.Err())
	}
}

func (s *Store) saveImage(ctx context.Context, scope Scope, image localImage) error {
	start := time.Now()
	// `docker save` writes its own temporary file next to the output, so give it a directory.
	dir, err := os.MkdirTemp(s.opts.Dir, saveDirPrefix)
	if err != nil {
		return fmt.Errorf("create cache directory: %w", err)
	}
	defer removeTree(dir)
	path := filepath.Join(dir, "image.tar")
	if err := exportImage(ctx, image.name, path); err != nil {
		return err
	}
	file, err := os.Open(path)
	if err != nil {
		return fmt.Errorf("open cache archive: %w", err)
	}
	defer file.Close()
	// Read it the way a restore will, so an archive no node can use is never stored.
	info, err := file.Stat()
	if err != nil {
		return fmt.Errorf("read cache archive size: %w", err)
	}
	archive, err := inspectArchive(file, info.Size())
	if err != nil {
		if errors.Is(err, errUnusableArchive) {
			s.markNotCacheable(image.id)
		}
		return err
	}
	if !archive.hasInlineCache {
		s.markNotCacheable(image.id)
		slog.Info("Devcontainer image has no build cache to store", "workspaceId", scope.WorkspaceID)
		return nil
	}
	exported := time.Now()

	enabled, url, err := s.uploadLink(ctx, scope, info.Size())
	if errors.Is(err, errRefused) {
		s.markNotCacheable(image.id)
	}
	if err != nil || !enabled {
		return err
	}
	etag, err := s.putArchive(ctx, url, file, info.Size())
	if err != nil {
		return err
	}
	s.remember(scope, storedImage{etag: etag, layers: archive.layers, imageID: image.id})
	slog.Info("Devcontainer cache saved", "workspaceId", scope.WorkspaceID, "bytes", info.Size(),
		"exportDuration", exported.Sub(start).Round(time.Millisecond),
		"uploadDuration", time.Since(exported).Round(time.Millisecond))
	return nil
}

func (s *Store) lookup(scope Scope) (storedImage, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	image, ok := s.known[scope.key()]
	return image, ok
}

func (s *Store) remember(scope Scope, image storedImage) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.known[scope.key()] = image
}

func (s *Store) forget(scope Scope) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.known, scope.key())
}

func (s *Store) isNotCacheable(imageID string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.notCacheable[imageID]
}

func (s *Store) markNotCacheable(imageID string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.notCacheable[imageID] = true
}

func (s *Store) requireFreeSpace(archiveBytes int64, factor int64) error {
	if err := os.MkdirAll(s.opts.Dir, 0o700); err != nil {
		return fmt.Errorf("create cache directory: %w", err)
	}
	var stat syscall.Statfs_t
	if err := syscall.Statfs(s.opts.Dir, &stat); err != nil {
		return fmt.Errorf("read free disk space: %w", err)
	}
	free := int64(stat.Bavail) * int64(stat.Bsize) // The field types differ between systems.
	if need := archiveBytes*factor + s.opts.MinFreeBytes; free < need {
		return fmt.Errorf("not enough disk for the devcontainer cache: %d bytes free, %d needed", free, need)
	}
	return nil
}

// removeLeftovers deletes archives a previous agent process left behind.
func (s *Store) removeLeftovers() {
	entries, err := os.ReadDir(s.opts.Dir)
	if err != nil {
		return
	}
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), restoreDirPrefix) || strings.HasPrefix(entry.Name(), saveDirPrefix) {
			removeTree(filepath.Join(s.opts.Dir, entry.Name()))
		}
	}
}

func removeTree(path string) {
	if err := os.RemoveAll(path); err != nil {
		slog.Warn("Failed to delete devcontainer cache files", "path", path, "error", err)
	}
}
