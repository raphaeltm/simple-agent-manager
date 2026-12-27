package gitrepo

import (
	"errors"
	"os/exec"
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
	}{
		{name: "old git", version: "git version 2.20.1", partial: true, want: "origin"},
		{name: "first git with the extension", version: "git version 2.17.1", partial: true, want: "origin"},
		{name: "git that refuses the extension", version: "git version 2.16.6", partial: true, wantErr: true, needsFull: true},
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
				if tc.version == "git version 1.8.3.1" && (len(args) < 2 || args[1] != "--file") {
					return "", errors.New("fatal: Expected git repo version <= 0, found 1")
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
