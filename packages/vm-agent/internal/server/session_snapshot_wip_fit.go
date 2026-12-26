package server

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
)

// errSnapshotBundleTooBig means the repository bundle does not fit in the room that is left.
var errSnapshotBundleTooBig = errors.New("snapshot WIP artifact exceeds remaining budget")

// snapshotWIPFitAttempts bounds how often a bundle is built again with fewer files. The sizes git
// reports are the ones it packs, so one rebuild is normally enough.
const snapshotWIPFitAttempts = 4

// snapshotWIPFit makes the repository bundle fit. Commits and changes to committed files cannot be
// left out, but files Git has never committed can: a downloaded model or data dump in the
// repository must not cost the conversation (task 2026-12-26-sleep-asks-the-agent).
type snapshotWIPFit struct {
	maxBytes int64
	leaveOut []string // paths the next bundle must not contain
	// Set when a bundle did not fit.
	bundleBytes int64
	newFiles    []snapshotNewFile
}

// snapshotNewFile is a file the bundle contains and HEAD does not.
type snapshotNewFile struct {
	path        string
	bytes       int64 // file size
	bundleBytes int64 // about what it adds to the bundle
}

// removeLeftOut takes the left-out paths out of a snapshot index.
func (f *snapshotWIPFit) removeLeftOut(ctx context.Context, git snapshotGitInputCommand, env []string) error {
	if f == nil || len(f.leaveOut) == 0 {
		return nil
	}
	if _, err := git(ctx, env, []byte(strings.Join(f.leaveOut, "\x00")+"\x00"), "update-index", "-z", "--force-remove", "--stdin"); err != nil {
		return fmt.Errorf("leave files out of the snapshot index: %w", err)
	}
	return nil
}

// check returns errSnapshotBundleTooBig when a bundle of this size does not fit, after listing the
// new files it contains. worktreeEnv selects the snapshot's index; the repository's own index is
// checked too, because a staged version can differ from the file on disk.
func (f *snapshotWIPFit) check(ctx context.Context, git snapshotGitInputCommand, worktreeEnv []string, size int64) error {
	if f == nil || f.maxBytes <= 0 || size <= f.maxBytes {
		return nil
	}
	f.bundleBytes = size
	left := snapshotPathSet(f.leaveOut)
	blobs := make(map[string]map[string]bool) // path -> objects
	var input strings.Builder
	for _, env := range [][]string{worktreeEnv, nil} {
		output, err := git(ctx, env, nil, "diff", "--cached", "--raw", "--no-abbrev", "--no-renames", "--diff-filter=A", "-z", "HEAD", "--")
		if err != nil {
			return fmt.Errorf("list new files in the snapshot: %w", err)
		}
		// Records are ":<old mode> <mode> <old object> <object> A" NUL "<path>" NUL.
		fields := strings.Split(output, "\x00")
		for index := 0; index+1 < len(fields); index += 2 {
			meta := strings.Fields(fields[index])
			path := filepath.ToSlash(filepath.Clean(fields[index+1]))
			if len(meta) < 5 || left[path] {
				continue
			}
			if blobs[path] == nil {
				blobs[path] = make(map[string]bool)
			}
			blobs[path][meta[3]] = true
			input.WriteString(meta[3] + "\n")
		}
	}
	f.newFiles = nil
	if len(blobs) == 0 {
		return errSnapshotBundleTooBig
	}
	output, err := git(ctx, nil, []byte(input.String()), "cat-file", "--batch-check=%(objectname) %(objectsize) %(objectsize:disk)")
	if err != nil {
		return fmt.Errorf("size new files in the snapshot: %w", err)
	}
	type blobSize struct{ bytes, packed int64 }
	sizes := make(map[string]blobSize)
	for _, line := range strings.Split(output, "\n") {
		fields := strings.Fields(line)
		if len(fields) != 3 {
			continue // "<object> missing", for example a submodule
		}
		bytes, bytesErr := strconv.ParseInt(fields[1], 10, 64)
		packed, packedErr := strconv.ParseInt(fields[2], 10, 64)
		if bytesErr == nil && packedErr == nil {
			sizes[fields[0]] = blobSize{bytes, packed}
		}
	}
	for path, objects := range blobs {
		file := snapshotNewFile{path: path}
		for object := range objects {
			file.bytes = max(file.bytes, sizes[object].bytes)
			file.bundleBytes += sizes[object].packed
		}
		f.newFiles = append(f.newFiles, file)
	}
	return errSnapshotBundleTooBig
}

// smallest is about how big a bundle without any new file would be.
func (f *snapshotWIPFit) smallest() int64 {
	size := f.bundleBytes
	for _, file := range f.newFiles {
		size -= file.bundleBytes
	}
	return max(size, 1)
}

// dropBiggest decides which new files the next bundle leaves out: the biggest first, until the
// rest should fit. It returns nil when leaving files out cannot help.
func (f *snapshotWIPFit) dropBiggest() []snapshotNewFile {
	sort.Slice(f.newFiles, func(i, j int) bool {
		if f.newFiles[i].bundleBytes != f.newFiles[j].bundleBytes {
			return f.newFiles[i].bundleBytes > f.newFiles[j].bundleBytes
		}
		return f.newFiles[i].path < f.newFiles[j].path
	})
	excess := f.bundleBytes - f.maxBytes
	for index, file := range f.newFiles {
		excess -= file.bundleBytes
		if excess < 0 {
			dropped := f.newFiles[:index+1]
			for _, entry := range dropped {
				f.leaveOut = append(f.leaveOut, entry.path)
			}
			return dropped
		}
	}
	return nil
}
