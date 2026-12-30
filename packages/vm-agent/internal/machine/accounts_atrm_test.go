//go:build !(integration && darwin)

package machine

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
)

// atTool stands in for the Mac's atrm, run as root, on a Mac whose service may not delete a job's file
// itself (its folder refuses): atrm removes a job by the name of its file. The job files the test plants
// count as the chat user's (owners), since a test cannot own a file as that user.
type atTool struct {
	mu      sync.Mutex
	batches [][]string
	owners  map[string]int // job file name: user ID
	fails   bool
	ignores bool // says it worked, and leaves the files
}

func (a *atTool) runs() [][]string {
	a.mu.Lock()
	defer a.mu.Unlock()
	return slices.Clone(a.batches)
}

func (a *atTool) set(change func()) {
	a.mu.Lock()
	defer a.mu.Unlock()
	change()
}

// withAtTool puts atTool in front of the Mac's other tools. Call it after onAMacWithLaunchd and
// withCronTool, whose plantingRoots gives the jobs folder.
func withAtTool(t *testing.T) *atTool {
	t.Helper()
	tool, inner, wasOwner := &atTool{owners: map[string]int{}}, hostRun, fileOwner
	t.Cleanup(func() { hostRun, fileOwner = inner, wasOwner })
	fileOwner = func(info fs.FileInfo) (int, bool) {
		tool.mu.Lock()
		defer tool.mu.Unlock()
		if id, ok := tool.owners[info.Name()]; ok {
			return id, true
		}
		return wasOwner(info)
	}
	hostRun = func(ctx context.Context, name string, args ...string) error {
		if name != "/usr/bin/atrm" {
			return inner(ctx, name, args...)
		}
		tool.mu.Lock()
		defer tool.mu.Unlock()
		tool.batches = append(tool.batches, slices.Clone(args))
		if tool.fails {
			return errors.New("exit status 1: atrm: not allowed")
		}
		if tool.ignores {
			return nil
		}
		for _, job := range args {
			if err := removeAsRoot(filepath.Join(scheduleRoot, "jobs", job)); err != nil {
				return err
			}
		}
		return nil
	}
	return tool
}

// plantJobs leaves count jobs for at of number, named as at names them, and closes the jobs folder to
// the service so that it may not delete them itself.
func plantJobs(t *testing.T, tool *atTool, number, count int) []string {
	t.Helper()
	folder := filepath.Join(scheduleRoot, "jobs")
	var paths []string
	for i := range count {
		name := fmt.Sprintf("a%05x%08x", i+1, 0x1d23541)
		path := filepath.Join(folder, name)
		if err := os.WriteFile(path, []byte("#!/bin/sh\ntrue\n"), 0o700); err != nil {
			t.Fatal(err)
		}
		tool.set(func() { tool.owners[name] = firstUserID + number })
		paths = append(paths, path)
	}
	if err := os.Chmod(folder, 0o555); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(folder, 0o755) })
	return paths
}

func anyLeft(paths []string) bool { return slices.ContainsFunc(paths, exists) }

func names(paths []string) []string {
	var out []string
	for _, path := range paths {
		out = append(out, filepath.Base(path))
	}
	return out
}

// Jobs for at that the service may not delete are removed by atrm, named by their files, on release
// and on the check before a new chat, and the number goes to the next chat. More jobs than one batch
// go in more than one run, in one clean-up.
func TestAtJobsTheServiceMayNotDeleteAreRemovedByTheSystemTool(t *testing.T) {
	t.Run("release", func(t *testing.T) {
		l, _ := onAMacWithLaunchd(t)
		withCronTool(t)
		tool := withAtTool(t)
		first := newChat(t, l, "A")
		jobs := plantJobs(t, tool, first, atToolBatch+44)
		if err := endChat(t, l, "A"); err != nil {
			t.Fatalf("the release of a chat whose jobs atrm removes: %v", err)
		}
		runs := tool.runs()
		if anyLeft(jobs) || len(runs) != 2 || len(runs[0]) != atToolBatch || !slices.Equal(slices.Sorted(slices.Values(slices.Concat(runs...))), names(jobs)) {
			t.Fatalf("jobs left %v; atrm ran %d times with %d names, want 2 runs naming each job", anyLeft(jobs), len(runs), len(slices.Concat(runs...)))
		}
		if exists(l.layout.clearing(first)) || l.layout.isRetired(first) {
			t.Fatalf("the number waits (%v) or is retired (%v)", exists(l.layout.clearing(first)), l.layout.isRetired(first))
		}
		if got := newChat(t, l, "B"); got != first {
			t.Errorf("the next chat got %d, want %d", got, first)
		}
	})
	t.Run("claim", func(t *testing.T) {
		l, _ := onAMacWithLaunchd(t)
		withCronTool(t)
		tool := withAtTool(t)
		first := newChat(t, l, "A")
		if err := endChat(t, l, "A"); err != nil {
			t.Fatal(err)
		}
		jobs := plantJobs(t, tool, first, 3)
		if got := newChat(t, l, "B"); got != first || l.layout.isRetired(first) {
			t.Errorf("the next chat got %d (want %d), retired %v", got, first, l.layout.isRetired(first))
		}
		if anyLeft(jobs) || len(tool.runs()) != 1 {
			t.Errorf("jobs left %v, atrm runs %q", anyLeft(jobs), tool.runs())
		}
	})
	t.Run("no jobs", func(t *testing.T) {
		l, _ := onAMacWithLaunchd(t)
		withCronTool(t)
		tool := withAtTool(t)
		newChat(t, l, "A")
		if err := endChat(t, l, "A"); err != nil {
			t.Fatal(err)
		}
		if runs := tool.runs(); len(runs) != 0 {
			t.Errorf("atrm ran with no jobs to remove: %q", runs)
		}
	})
}

// Only the user's own jobs, named as at names them, go to atrm: another user's job, a file of the user
// that at did not name, and the user's output in the spool folder are left to the check.
func TestOnlyTheUsersOwnAtJobsGoToTheTool(t *testing.T) {
	l, _ := onAMacWithLaunchd(t)
	withCronTool(t)
	tool := withAtTool(t)
	first := newChat(t, l, "A")
	folder := filepath.Join(scheduleRoot, "jobs")
	other, odd := filepath.Join(folder, "a00003019d0000"), filepath.Join(folder, "-r")
	output := filepath.Join(scheduleRoot, "spool", "a00004019d0000")
	for path, owner := range map[string]int{other: firstUserID + first + 1, odd: firstUserID + first, output: firstUserID + first} {
		if err := os.WriteFile(path, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		tool.set(func() { tool.owners[filepath.Base(path)] = owner })
	}
	jobs := plantJobs(t, tool, first, 1)
	if err := l.Remove(t.Context(), "A"); err == nil {
		t.Fatal("a chat with a file of its user left in the jobs folder was removed")
	}
	if got := slices.Concat(tool.runs()...); !slices.Equal(got, names(jobs)) {
		t.Errorf("atrm was given %q, want only %q", got, names(jobs))
	}
	if !exists(other) || !exists(odd) || anyLeft(jobs) {
		t.Errorf("another user's job went (%v), the odd file went (%v), or the job stayed (%v)", !exists(other), !exists(odd), anyLeft(jobs))
	}
	if exists(output) {
		t.Error("the user's output in the spool folder was not deleted by the clear")
	}
}

// When atrm fails, or says it worked and leaves the jobs, they stay: the check finds them and keeps
// the number from the next chat, on release and on claim. A failure is logged with the user.
func TestAtJobsTheToolLeavesKeepTheNumber(t *testing.T) {
	for _, tc := range []struct {
		name    string
		ignores bool
	}{{"atrm fails", false}, {"atrm says it worked", true}} {
		t.Run(tc.name+"/release", func(t *testing.T) {
			l, _ := onAMacWithLaunchd(t)
			withCronTool(t)
			tool := withAtTool(t)
			tool.set(func() { tool.fails, tool.ignores = !tc.ignores, tc.ignores })
			logs := captureLogs(t)
			first := newChat(t, l, "A")
			jobs := plantJobs(t, tool, first, 2)
			if err := l.Remove(t.Context(), "A"); err == nil {
				t.Fatal("a chat whose jobs stayed was removed")
			}
			if !anyLeft(jobs) || len(tool.runs()) != 1 {
				t.Fatalf("the jobs went (%v), or atrm did not run once: %q", !anyLeft(jobs), tool.runs())
			}
			if note, ok := readNote(l.layout.clearing(first)); !ok || note.State != stateFound || !strings.Contains(note.Reason, "jobs of "+accountName(first)) {
				t.Errorf("the number is not held for the jobs: %+v (%v)", note, ok)
			}
			line := atWarned(logs)
			if tc.ignores != (line == "") || (!tc.ignores && (!strings.Contains(line, "user="+accountName(first)) || !strings.Contains(line, "not allowed"))) {
				t.Errorf("the warning is %q, with atrm failing %v", line, !tc.ignores)
			}
			if got := newChat(t, l, "B"); got == first {
				t.Error("a new chat got the number of a chat whose jobs stayed")
			}
		})
		t.Run(tc.name+"/claim", func(t *testing.T) {
			l, _ := onAMacWithLaunchd(t)
			withCronTool(t)
			tool := withAtTool(t)
			first := newChat(t, l, "A")
			if err := endChat(t, l, "A"); err != nil {
				t.Fatal(err)
			}
			jobs := plantJobs(t, tool, first, 2)
			tool.set(func() { tool.fails, tool.ignores = !tc.ignores, tc.ignores })
			if got := newChat(t, l, "B"); got == first {
				t.Fatal("a new chat got a number whose jobs stayed")
			}
			if !anyLeft(jobs) || len(tool.runs()) == 0 {
				t.Errorf("the jobs went (%v), or atrm did not run: %q", !anyLeft(jobs), tool.runs())
			}
		})
	}
}

// atWarned picks out the clear's warning about atrm.
func atWarned(logs *lockedBuffer) string {
	for _, line := range strings.Split(logs.String(), "\n") {
		if strings.Contains(line, "did not remove the at jobs") {
			return line
		}
	}
	return ""
}
