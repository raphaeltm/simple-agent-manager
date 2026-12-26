package server

import (
	"context"
	"path/filepath"
	"strconv"
	"testing"
)

// Git before 2.31 cannot read the refs of a bundle from stdin, and CI has a newer one, so this checks how
// git is called as well as that both ways write the same commits.
func TestSnapshotBundleNeedsNoStdinForOldGit(t *testing.T) {
	repo := initSnapshotTestRepo(t)
	runGit(t, repo, "commit", "--allow-empty", "-m", "second")
	for _, tc := range []struct {
		name      string
		excluded  int
		wantStdin bool
	}{
		{name: "ordinary save", excluded: 3},
		{name: "more exclusions than fit in arguments", excluded: snapshotBundleMaxArguments, wantStdin: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			revisions := []string{"HEAD"}
			for range tc.excluded {
				revisions = append(revisions, "^HEAD~1")
			}
			run := standaloneSnapshotGitWithInput(repo)
			usedStdin := false
			path := filepath.Join(t.TempDir(), strconv.Itoa(tc.excluded)+".bundle")
			err := createSnapshotBundle(context.Background(), func(ctx context.Context, env []string, input []byte, args ...string) (string, error) {
				usedStdin = len(input) > 0
				return run(ctx, env, input, args...)
			}, path, revisions)
			if err != nil {
				t.Fatal(err)
			}
			if usedStdin != tc.wantStdin {
				t.Fatalf("revisions on stdin = %v, want %v", usedStdin, tc.wantStdin)
			}
			if got, want := gitOutput(t, repo, "bundle", "list-heads", path), gitOutput(t, repo, "rev-parse", "HEAD")+" HEAD"; got != want {
				t.Fatalf("bundle heads = %q, want %q", got, want)
			}
		})
	}
}
