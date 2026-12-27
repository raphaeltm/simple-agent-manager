package server

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"
)

// The Go versions stand in for GNU find and stat on a Mac, and the same parsers read both.
func TestLocalFileFactsSayWhatFindAndStatSay(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("needs GNU find and stat")
	}
	dir := t.TempDir()
	at := time.Unix(1_700_000_000, 123_000_000)
	for name, create := range map[string]func(string) error{
		"notes with spaces.txt": func(p string) error { return os.WriteFile(p, []byte("hello"), 0o600) },
		".hidden":               func(p string) error { return os.WriteFile(p, nil, 0o600) },
		"folder":                func(p string) error { return os.Mkdir(p, 0o700) },
		"link":                  func(p string) error { return os.Symlink("folder", p) },
	} {
		path := filepath.Join(dir, name)
		if err := create(path); err != nil {
			t.Fatal(err)
		}
		if name != "link" {
			if err := os.Chtimes(path, at, at); err != nil {
				t.Fatal(err)
			}
		}
		if name == ".hidden" {
			continue // stat calls it "regular empty file", which reads as a regular file
		}
		want, err := exec.Command("stat", "-c", "%F\t%s\t%Y", "--", path).Output()
		if err != nil {
			t.Fatal(err)
		}
		if got, err := localFileFacts(path); err != nil || got != string(want) {
			t.Errorf("%s: %q (%v), want %q", name, got, err, want)
		}
	}
	if _, err := localFileFacts(filepath.Join(dir, "gone")); err == nil {
		t.Error("a missing file has facts")
	}

	output, err := exec.Command("find", dir, "-maxdepth", "1", "-not", "-name", ".", "-printf", `%y\t%s\t%T@\t%f\n`).Output()
	if err != nil {
		t.Fatal(err)
	}
	local, err := localDirectoryList(t.Context(), dir)
	if err != nil {
		t.Fatal(err)
	}
	want, got := parseFileListOutput(string(output)), parseFileListOutput(local)
	want = slices.DeleteFunc(want, func(e FileEntry) bool { return e.Name == filepath.Base(dir) })
	for _, list := range [][]FileEntry{want, got} { // each in the order of the disk
		slices.SortFunc(list, func(a, b FileEntry) int { return strings.Compare(a.Name, b.Name) })
	}
	if len(got) != 4 || !slices.Equal(got, want) {
		t.Errorf("list = %+v, want %+v", got, want)
	}
	if _, err := localDirectoryList(t.Context(), filepath.Join(dir, "gone")); err == nil {
		t.Error("a missing folder has a list")
	}
	late, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := localDirectoryList(late, dir); !errors.Is(err, context.Canceled) {
		t.Errorf("after the caller gave up: %v", err)
	}
}

func TestStandaloneCommandsAreWhereEachSystemKeepsThem(t *testing.T) {
	for _, c := range []struct{ system, command, want string }{
		{"linux", "git", "/usr/bin/git"},
		{"linux", "cat", "/usr/bin/cat"},
		{"darwin", "git", "/usr/bin/git"},
		{"darwin", "cat", "/bin/cat"},
		{"darwin", "mkdir", "/bin/mkdir"},
	} {
		if got, err := standaloneWorkspaceCommandPath(c.system, c.command); err != nil || got != c.want {
			t.Errorf("%s on %s = %q (%v), want %q", c.command, c.system, got, err, c.want)
		}
	}
	for _, system := range []string{"linux", "darwin"} {
		if got, err := standaloneWorkspaceCommandPath(system, "curl"); err == nil || strings.Contains(got, "curl") {
			t.Errorf("curl on %s = %q, want a refusal", system, got)
		}
	}
}

func TestBackupOfAMacLeavesItsLibraryOut(t *testing.T) {
	if got := macHomeCaptureExcludePrefixes("darwin"); !slices.Contains(got, "Library") {
		t.Errorf("left out on a Mac: %v", got)
	}
	if got := macHomeCaptureExcludePrefixes("linux"); got != nil {
		t.Errorf("left out on Linux: %v", got)
	}
}
