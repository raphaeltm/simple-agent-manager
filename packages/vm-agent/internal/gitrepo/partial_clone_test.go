package gitrepo

import (
	"errors"
	"os/exec"
	"slices"
	"strings"
	"testing"
)

func TestSupportOldGitInPartialClone(t *testing.T) {
	for _, tc := range []struct {
		name, version string
		partial       bool
		want          string
		wantErr       bool
		needsFull     bool
		refusesRepo   bool
	}{
		{name: "old git", version: "git version 2.20.1", partial: true, want: "origin"},
		{name: "first git with the extension", version: "git version 2.17.1", partial: true, want: "origin"},
		{name: "git that refuses the extension", version: "git version 2.16.6", partial: true, wantErr: true, needsFull: true},
		{name: "git that refuses what a newer one set", version: "git version 2.11.4", partial: true, wantErr: true, needsFull: true, refusesRepo: true},
		{name: "git before version 2", version: "git version 1.8.3.1", partial: true, wantErr: true, needsFull: true},
		{name: "last git without support", version: "git version 2.23.4", partial: true, want: "origin"},
		{name: "first git with support", version: "git version 2.24.0", partial: true},
		{name: "vendor suffix", version: "git version 2.39.5 (Apple Git-154)", partial: true},
		{name: "next major", version: "git version 3.0.1", partial: true},
		{name: "old git in a full clone", version: "git version 2.20.1"},
		{name: "unreadable version", version: "unknown", partial: true, wantErr: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			git := func(args ...string) (string, error) {
				out, err := exec.Command("git", append([]string{"-C", dir}, args...)...).Output()
				return string(out), err
			}
			if _, err := git("init"); err != nil {
				t.Fatal(err)
			}
			if tc.partial {
				if _, err := git("config", "remote.origin.promisor", "true"); err != nil {
					t.Fatal(err)
				}
			}
			err := SupportOldGitInPartialClone(func(args ...string) (string, error) {
				if args[0] == "version" {
					return tc.version + "\n", nil
				}
				if tc.refusesRepo && !slices.Contains(args, "--file") {
					return "", errors.New("exit status 1")
				}
				return git(args...)
			})
			if (err != nil) != tc.wantErr || errors.Is(err, ErrGitNeedsFullClone) != tc.needsFull {
				t.Fatalf("error = %v, want error %v, needs a full clone %v", err, tc.wantErr, tc.needsFull)
			}
			got, _ := git("config", "--get", "extensions.partialClone")
			if strings.TrimSpace(got) != tc.want {
				t.Fatalf("extensions.partialClone = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestSupportOldGitInPartialCloneReportsACheckThatCouldNotRun(t *testing.T) {
	err := SupportOldGitInPartialClone(func(...string) (string, error) {
		return "", exec.Command("sh", "-c", "exit 126").Run()
	})
	if err == nil || errors.Is(err, ErrGitNeedsFullClone) {
		t.Fatalf("error = %v, want one that says nothing about the version", err)
	}
}
