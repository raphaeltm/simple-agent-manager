package server

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"sort"
	"strconv"
	"strings"
)

// errSnapshotBundleTooBig means the repository bundle does not fit in the room that is left.
var errSnapshotBundleTooBig = errors.New("snapshot WIP artifact exceeds remaining budget")

// snapshotWIPFitAttempts bounds how often a bundle is built again with fewer files. The sizes git
// reports are the ones it packs, so one rebuild is normally enough.
const snapshotWIPFitAttempts = 4

// snapshotWIPSmallFileShare is the part of the budget (1/256, so 1 MiB of 256 MiB) below which a new
// file is not given up to make room for the conversation: it is more likely written than downloaded,
// and leaving out many of them would gain little.
const snapshotWIPSmallFileShare = 256

// snapshotWIPFit makes the repository bundle fit. Commits and changes to committed files cannot be
// left out, but files Git has never committed can: a downloaded model or data dump in the
// repository must not cost the conversation (task 2026-12-26-sleep-asks-the-agent).
type snapshotWIPFit struct {
	maxBytes   int64
	totalBytes int64    // the room there would be without a conversation; 0 if there is none
	leaveOut   []string // paths the next bundle must not contain
	smallToo   bool     // small new files may be left out as well
	// Set when a bundle did not fit.
	bundleBytes int64
	newFiles    []snapshotNewFile
	packed      map[string]int64 // object -> about what it adds to the bundle
}

// snapshotNewFile is a file the bundle contains and HEAD does not.
type snapshotNewFile struct {
	path    string
	bytes   int64
	objects []string // more than one if the staged version differs from the one on disk
}

// check returns errSnapshotBundleTooBig when a bundle of this size does not fit, after listing the
// new files it contains. envs select the indexes the bundle's two trees came from.
func (f *snapshotWIPFit) check(ctx context.Context, git snapshotGitInputCommand, size int64, envs ...[]string) error {
	if f == nil || size <= f.maxBytes {
		return nil
	}
	f.bundleBytes = size
	f.newFiles, f.packed = nil, make(map[string]int64)
	files := make(map[string]map[string]bool) // path -> objects
	moved := make(map[string]bool)
	for _, env := range envs {
		added, err := addedSnapshotFiles(ctx, git, env, nil)
		if err != nil {
			return err
		}
		movedHere, err := movedSnapshotFiles(ctx, git, env)
		if err != nil {
			return err
		}
		maps.Copy(moved, movedHere)
		for _, entry := range added {
			if files[entry.path] == nil {
				files[entry.path] = make(map[string]bool)
			}
			files[entry.path][entry.object] = true
		}
	}
	// A file can be moved on disk and still be new to the index. It is left out of both or of neither.
	for path := range moved {
		delete(files, path)
	}
	if len(files) == 0 {
		return errSnapshotBundleTooBig
	}
	committed, err := committedSnapshotObjects(ctx, git)
	if err != nil {
		return err
	}
	var input strings.Builder
	for path, objects := range files {
		file := snapshotNewFile{path: path}
		for object := range objects {
			if !committed[object] {
				file.objects = append(file.objects, object)
				input.WriteString(object + "\n")
			}
		}
		if len(file.objects) > 0 {
			sort.Strings(file.objects)
			f.newFiles = append(f.newFiles, file)
		}
	}
	if len(f.newFiles) == 0 {
		return errSnapshotBundleTooBig
	}
	output, err := git(ctx, nil, []byte(input.String()), "cat-file", "--batch-check=%(objectname) %(objectsize) %(objectsize:disk)")
	if err != nil {
		return fmt.Errorf("size new files in the snapshot: %w", err)
	}
	sizes := make(map[string]int64)
	for _, line := range strings.Split(output, "\n") {
		fields := strings.Fields(line)
		if len(fields) != 3 {
			continue // "<object> missing", for example a submodule
		}
		bytes, bytesErr := strconv.ParseInt(fields[1], 10, 64)
		packed, packedErr := strconv.ParseInt(fields[2], 10, 64)
		if bytesErr == nil && packedErr == nil {
			sizes[fields[0]], f.packed[fields[0]] = bytes, packed
		}
	}
	for index := range f.newFiles {
		for _, object := range f.newFiles[index].objects {
			f.newFiles[index].bytes = max(f.newFiles[index].bytes, sizes[object])
		}
	}
	return errSnapshotBundleTooBig
}

// smallest is about how big a bundle without any new file would be.
func (f *snapshotWIPFit) smallest() int64 {
	size := f.bundleBytes
	for _, packed := range f.packed {
		size -= packed
	}
	return max(size, 1)
}

func (f *snapshotWIPFit) packedBytes(file snapshotNewFile) (size int64) {
	for _, object := range file.objects {
		size += f.packed[object]
	}
	return size
}

// dropBiggest decides which new files the next bundle leaves out: the biggest first, until the
// rest should fit. It returns nil when leaving files out cannot help.
func (f *snapshotWIPFit) dropBiggest() []snapshotNewFile {
	// If the repository could be saved without its big new files and without the conversation, only
	// big files make room. The rest is worth more than the conversation (snapshotArtifactCapture.capture).
	least := f.totalBytes / snapshotWIPSmallFileShare
	if !f.smallToo {
		rest, counted := f.bundleBytes, make(map[string]bool)
		for _, file := range f.newFiles {
			for _, object := range file.objects {
				if file.bytes >= least && !counted[object] {
					counted[object] = true
					rest -= f.packed[object]
				}
			}
		}
		f.smallToo = rest > f.totalBytes
	}
	if f.smallToo {
		least = 0
	}
	files := make([]snapshotNewFile, 0, len(f.newFiles))
	holders := make(map[string]int) // files that still hold an object
	for _, file := range f.newFiles {
		for _, object := range file.objects {
			holders[object]++
		}
		if file.bytes >= least {
			files = append(files, file)
		}
	}
	// Copies of one file sort next to each other: Git stores them once, so room is only gained
	// when the last copy goes.
	sort.Slice(files, func(i, j int) bool {
		left, right := f.packedBytes(files[i]), f.packedBytes(files[j])
		if left != right {
			return left > right
		}
		if leftObjects, rightObjects := strings.Join(files[i].objects, " "), strings.Join(files[j].objects, " "); leftObjects != rightObjects {
			return leftObjects < rightObjects
		}
		return files[i].path < files[j].path
	})
	excess := f.bundleBytes - f.maxBytes
	for index, file := range files {
		for _, object := range file.objects {
			if holders[object]--; holders[object] == 0 {
				excess -= f.packed[object]
			}
		}
		if excess < 0 {
			dropped := files[:index+1]
			for _, entry := range dropped {
				f.leaveOut = append(f.leaveOut, entry.path)
			}
			return dropped
		}
	}
	return nil
}
