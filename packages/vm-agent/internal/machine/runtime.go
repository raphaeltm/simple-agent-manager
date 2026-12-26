package machine

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/workspace/vm-agent/internal/acp"
)

const (
	nodeVersion     = "v22.24.0"
	downloadTimeout = 15 * time.Minute
	warmTimeout     = 15 * time.Minute
	warmRetryMin    = time.Minute
	warmRetryMax    = time.Hour
)

// Node.js publishes these in SHASUMS256.txt. The coding agents need Node 22 or later, and what a
// machine already has varies, so SAM brings its own and leaves the machine's alone.
var nodeSHA256 = map[string]string{
	"linux-arm64": "c43161714546e5d65752727747aa2cec49248b03429bc26d406a8c1b097cee85",
	"linux-x64":   "041b90ba23e6cdf953295aa9eb437e4eba1e161eb492d52b63c1860ae428a463",
}

// sharedAgents are installed ahead of time, so a workspace starts its agent instead of an install.
var sharedAgents = []string{"claude-code", "openai-codex"}

// download fetches a URL into a private file and keeps it only if its digest matches. An empty
// digest is accepted only for the agent binary, which SAM serves itself over the same TLS.
func download(ctx context.Context, from, sha, to string, mode os.FileMode) error {
	ctx, cancel := context.WithTimeout(ctx, downloadTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, from, nil)
	if err != nil {
		return err
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("download failed with HTTP %d", resp.StatusCode)
	}
	tmp, err := os.CreateTemp(filepath.Dir(to), ".download-*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	digest := sha256.New()
	_, copyErr := io.Copy(io.MultiWriter(tmp, digest), resp.Body)
	if err := errors.Join(copyErr, tmp.Chmod(mode), tmp.Sync(), tmp.Close()); err != nil {
		return err
	}
	if got := hex.EncodeToString(digest.Sum(nil)); sha != "" && got != sha {
		return fmt.Errorf("downloaded file does not match its published checksum (got %s)", got)
	}
	return os.Rename(tmp.Name(), to)
}

func platform() string {
	arch := runtime.GOARCH
	if arch == "amd64" {
		arch = "x64"
	}
	return runtime.GOOS + "-" + arch
}

func (l Layout) installNode(ctx context.Context) error {
	if _, err := os.Stat(filepath.Join(l.Node(), "bin", "node")); err == nil {
		return nil
	}
	sha := nodeSHA256[platform()]
	if sha == "" {
		return fmt.Errorf("no Node.js build is pinned for %s", platform())
	}
	name := "node-" + nodeVersion + "-" + platform()
	archive := filepath.Join(l.State(), name+".tar.gz")
	defer os.Remove(archive)
	if err := download(ctx, "https://nodejs.org/dist/"+nodeVersion+"/"+name+".tar.gz", sha, archive, 0o600); err != nil {
		return err
	}
	fresh := l.Node() + ".new"
	if err := os.RemoveAll(fresh); err != nil {
		return err
	}
	if err := unpack(archive, fresh); err != nil {
		return err
	}
	return os.Rename(fresh, l.Node())
}

// unpack extracts a verified .tar.gz without its top directory. os.Root refuses any entry that
// would land outside the destination.
func unpack(archive, to string) error {
	file, err := os.Open(archive)
	if err != nil {
		return err
	}
	defer file.Close()
	zipped, err := gzip.NewReader(file)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(to, 0o755); err != nil {
		return err
	}
	root, err := os.OpenRoot(to)
	if err != nil {
		return err
	}
	defer root.Close()
	for reader := tar.NewReader(zipped); ; {
		entry, err := reader.Next()
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
		_, name, _ := strings.Cut(strings.TrimSuffix(entry.Name, "/"), "/")
		if name == "" {
			continue
		}
		if err := root.MkdirAll(filepath.Dir(name), 0o755); err != nil {
			return err
		}
		switch entry.Typeflag {
		case tar.TypeDir:
			err = root.MkdirAll(name, 0o755)
		case tar.TypeSymlink:
			err = root.Symlink(entry.Linkname, name)
		case tar.TypeReg:
			var out *os.File
			if out, err = root.OpenFile(name, os.O_CREATE|os.O_EXCL|os.O_WRONLY, entry.FileInfo().Mode().Perm()); err == nil {
				_, copyErr := io.Copy(out, reader)
				err = errors.Join(copyErr, out.Close())
			}
		}
		if err != nil {
			return fmt.Errorf("unpack %s: %w", name, err)
		}
	}
}

// installTools puts in place what every workspace needs to start. It is quick when nothing changed.
func (l Layout) installTools(ctx context.Context) error {
	return errors.Join(l.installNode(ctx), l.prepareDocker(ctx))
}

// prepare installs what this version of SAM pins, and tries again until it has everything. It calls
// tools and agents after the first attempt at each, whether or not that worked.
func (l Layout) prepare(ctx context.Context, controlPlaneURL string, tools, agents func()) {
	missingTools := l.installTools(ctx)
	tools()
	for delay := warmRetryMin; ctx.Err() == nil; delay = min(2*delay, warmRetryMax) {
		if missingTools != nil {
			missingTools = l.installTools(ctx)
		}
		err := errors.Join(missingTools, l.warmShared(ctx, controlPlaneURL))
		if agents != nil {
			agents()
			agents = nil
		}
		if err == nil {
			slog.Info("machine: tools and shared agents ready")
			return
		}
		slog.Warn("machine: tools or shared agents missing, trying again", "in", delay, "error", err)
		pause(ctx, delay)
	}
}

// warm installs the shared coding agents where NPM_CONFIG_PREFIX points. See warmShared.
func warm(ctx context.Context, controlPlaneURL string) error {
	var failed error
	for _, agent := range sharedAgents {
		if err := acp.InstallShared(ctx, agent, controlPlaneURL); err != nil {
			failed = errors.Join(failed, fmt.Errorf("%s: %w", agent, err))
		}
	}
	return failed
}

func agentDownloadURL(controlPlane, release string) string {
	query := url.Values{"os": {runtime.GOOS}, "arch": {runtime.GOARCH}, "release": {release}}
	return strings.TrimRight(controlPlane, "/") + "/api/agent/download?" + query.Encode()
}
