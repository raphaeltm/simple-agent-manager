package cache

import (
	"archive/tar"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"
)

const (
	// maxArchiveEntries bounds the file count of an image archive. Docker images have at most
	// 127 layers, plus a handful of manifests.
	maxArchiveEntries = 4096
	// maxMetadataBytes bounds the JSON files read into memory.
	maxMetadataBytes = 16 << 20
)

// errUnusableArchive marks a stored archive that no build can use, however often it is fetched.
var errUnusableArchive = errors.New("devcontainer cache archive is not usable")

// archiveFile matches the files `docker save` writes: an OCI layout plus Docker's own index.
var archiveFile = regexp.MustCompile(`^(index\.json|oci-layout|manifest\.json|repositories|blobs/sha256/[0-9a-f]{64})$`)

var sha256Digest = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)

type archiveInfo struct {
	// digest is the entry in index.json that BuildKit imports.
	digest         string
	layers         string
	hasInlineCache bool
}

// extractArchive unpacks an image archive of size bytes into dir, checking every blob against its
// name.
func extractArchive(source io.Reader, size int64, dir string) (archiveInfo, error) {
	root, err := os.OpenRoot(dir)
	if err != nil {
		return archiveInfo{}, fmt.Errorf("open cache directory: %w", err)
	}
	defer root.Close()
	if err := root.MkdirAll("blobs/sha256", 0o700); err != nil {
		return archiveInfo{}, fmt.Errorf("create cache directory: %w", err)
	}
	files := map[string]bool{}
	err = walkArchive(source, size, func(name string, content io.Reader) error {
		file, err := root.OpenFile(name, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
		if errors.Is(err, os.ErrExist) {
			return unusable("%s appears twice", name)
		}
		if err != nil {
			return fmt.Errorf("write cache file: %w", err)
		}
		hash := sha256.New()
		_, copyErr := io.Copy(io.MultiWriter(file, hash), content)
		if err := errors.Join(copyErr, file.Close()); err != nil {
			return err
		}
		if strings.HasPrefix(name, "blobs/") && hex.EncodeToString(hash.Sum(nil)) != path.Base(name) {
			return unusable("%s does not match its digest", name)
		}
		files[name] = true
		return nil
	})
	if err != nil {
		return archiveInfo{}, err
	}
	info, err := describeArchive(files, func(name string) ([]byte, error) {
		file, err := root.Open(filepath.FromSlash(name))
		if err != nil {
			return nil, err
		}
		defer file.Close()
		return readMetadata(file)
	})
	if err == nil && !info.hasInlineCache {
		err = unusable("it has no build cache")
	}
	return info, err
}

// inspectArchive reads an archive `docker save` just wrote, under the rules a restore applies.
func inspectArchive(file io.ReadSeeker, size int64) (archiveInfo, error) {
	walk := func(visit func(name string, content io.Reader) error) error {
		if _, err := file.Seek(0, io.SeekStart); err != nil {
			return err
		}
		return walkArchive(file, size, visit)
	}
	files := map[string]bool{}
	err := walk(func(name string, _ io.Reader) error {
		files[name] = true
		return nil
	})
	if err != nil {
		return archiveInfo{}, err
	}
	return describeArchive(files, func(wanted string) ([]byte, error) {
		var found []byte
		err := walk(func(name string, content io.Reader) error {
			if name != wanted {
				return nil
			}
			data, err := readMetadata(content)
			found = data
			return err
		})
		if err == nil && found == nil {
			err = os.ErrNotExist
		}
		return found, err
	})
}

// describeArchive checks that an archive holds one complete image, given the files in it.
func describeArchive(files map[string]bool, read func(name string) ([]byte, error)) (archiveInfo, error) {
	var index struct {
		Manifests []struct {
			Digest string `json:"digest"`
		} `json:"manifests"`
	}
	if err := readJSON(read, "index.json", &index); err != nil {
		return archiveInfo{}, err
	}
	var images []struct {
		Config string   `json:"Config"`
		Layers []string `json:"Layers"`
	}
	if err := readJSON(read, "manifest.json", &images); err != nil {
		return archiveInfo{}, err
	}
	if len(index.Manifests) != 1 || !sha256Digest.MatchString(index.Manifests[0].Digest) || len(images) != 1 {
		return archiveInfo{}, unusable("it does not hold exactly one image")
	}
	// BuildKit fetches layers one by one and keeps retrying a missing one.
	for _, name := range append([]string{blobName(index.Manifests[0].Digest)}, images[0].Layers...) {
		if !files[name] {
			return archiveInfo{}, unusable("%s is missing", name)
		}
	}
	var imageConfig struct {
		RootFS struct {
			DiffIDs []string `json:"diff_ids"`
		} `json:"rootfs"`
		// BuildKit's inline cache. Without it an image cannot serve as a build cache.
		InlineCache json.RawMessage `json:"moby.buildkit.cache.v0"`
	}
	if err := readJSON(read, images[0].Config, &imageConfig); err != nil {
		return archiveInfo{}, err
	}
	if len(imageConfig.RootFS.DiffIDs) == 0 || len(images[0].Layers) != len(imageConfig.RootFS.DiffIDs) {
		return archiveInfo{}, unusable("its image has no layers or an incomplete list of them")
	}
	return archiveInfo{
		digest:         index.Manifests[0].Digest,
		layers:         layersFingerprint(imageConfig.RootFS.DiffIDs),
		hasInlineCache: len(imageConfig.InlineCache) > 0,
	}, nil
}

func blobName(digest string) string {
	return "blobs/" + strings.Replace(digest, ":", "/", 1)
}

func readJSON(read func(string) ([]byte, error), name string, value any) error {
	if !archiveFile.MatchString(name) {
		return unusable("it names an unexpected file")
	}
	data, err := read(name)
	if errors.Is(err, os.ErrNotExist) {
		return unusable("%s is missing", name)
	}
	if err != nil {
		return err
	}
	if err := json.Unmarshal(data, value); err != nil {
		return unusable("%s is not valid JSON", name)
	}
	return nil
}

func readMetadata(source io.Reader) ([]byte, error) {
	data, err := io.ReadAll(io.LimitReader(source, maxMetadataBytes+1))
	if err == nil && len(data) > maxMetadataBytes {
		err = unusable("its metadata is too large")
	}
	return data, err
}

// walkArchive visits the regular files of an image archive of size bytes and refuses anything else.
func walkArchive(source io.Reader, size int64, visit func(name string, content io.Reader) error) error {
	reader := tar.NewReader(source)
	for entries := 0; ; entries++ {
		header, err := reader.Next()
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return unusable("it is not a valid tar file")
		}
		if entries >= maxArchiveEntries {
			return unusable("it has too many files")
		}
		name := strings.TrimSuffix(header.Name, "/")
		if header.Typeflag == tar.TypeDir && (name == "blobs" || name == "blobs/sha256") {
			continue
		}
		if header.Typeflag != tar.TypeReg || !archiveFile.MatchString(name) {
			return unusable("it contains an unexpected entry")
		}
		// A sparse entry can claim far more content than the archive holds, and reading it would fill
		// the disk with zeros.
		if header.Size > size {
			return unusable("%s is larger than the archive", name)
		}
		size -= header.Size
		if err := visit(name, reader); err != nil {
			if errors.Is(err, tar.ErrHeader) || errors.Is(err, io.ErrUnexpectedEOF) {
				return unusable("it is cut short")
			}
			return err
		}
	}
}

func layersFingerprint(layers []string) string {
	sum := sha256.Sum256([]byte(strings.Join(layers, "\n")))
	return hex.EncodeToString(sum[:])
}

func unusable(format string, args ...any) error {
	return fmt.Errorf("%w: "+format, append([]any{errUnusableArchive}, args...)...)
}
