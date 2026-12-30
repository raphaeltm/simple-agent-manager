package server

import (
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// commitColonFile adds a tracked file named ":x" beside a tracked "x", then changes both, so a
// diff of one can be told from a diff of the other.
func commitColonFile(t *testing.T, repo string) {
	t.Helper()
	write := func(name, content string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(repo, name), []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	git := func(args ...string) {
		t.Helper()
		cmd := exec.Command("/usr/bin/git", append([]string{"-c", "user.email=t@example.com", "-c", "user.name=T", "--literal-pathspecs"}, args...)...)
		cmd.Dir = repo
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
	}
	write("x", "plain before\n")
	write(":x", "colon before\n")
	git("add", "--", "x", ":x")
	git("commit", "-q", "-m", "colon file")
	write("x", "plain after\n")
	write(":x", "colon after\n")
}

// A path starting with ":" is git pathspec magic unless git is told otherwise: ":x" would diff
// "x". The diff must be of the file the caller named, for the owner and for a teammate.
func TestGitDiffReadsAColonPathAsAName(t *testing.T) {
	forEachConfinementRuntime(t, func(t *testing.T, f confinementFixture) {
		commitColonFile(t, f.repo)
		for _, tc := range []struct {
			name   string
			params map[string]string
		}{
			{"owner", map[string]string{"path": ":x"}},
			{"teammate", confined(map[string]string{"path": ":x"})},
		} {
			rec := f.get(t, "git/diff", tc.params)
			body := bodyOf(t, rec)
			if rec.Code != http.StatusOK || !strings.Contains(body, "colon after") || strings.Contains(body, "plain after") {
				t.Errorf("%s git/diff of \":x\": %d %s; want the diff of \":x\" only", tc.name, rec.Code, body)
			}
		}
		// Liveness: the plain file still diffs as itself.
		rec := f.get(t, "git/diff", map[string]string{"path": "x"})
		if body := bodyOf(t, rec); rec.Code != http.StatusOK || !strings.Contains(body, "plain after") || strings.Contains(body, "colon after") {
			t.Fatalf("git/diff of \"x\": %d %s", rec.Code, body)
		}
	})
}

// git show reads an argument starting with "-" as an option, so a ref that starts with one is
// refused before git runs. A ref with a dash inside it, and HEAD, still read the file.
func TestGitFileRefusesARefThatStartsWithADash(t *testing.T) {
	forEachConfinementRuntime(t, func(t *testing.T, f confinementFixture) {
		for _, ref := range []string{"-S", "-p"} {
			rec := f.get(t, "git/file", map[string]string{"path": "README.md", "ref": ref})
			if body := bodyOf(t, rec); rec.Code != http.StatusBadRequest || !strings.Contains(body, "git ref starts with -") {
				t.Errorf("git/file ref=%q: %d %s; want 400", ref, rec.Code, body)
			}
		}
		rec := f.get(t, "git/file", map[string]string{"path": "README.md", "ref": "HEAD"})
		if body := bodyOf(t, rec); rec.Code != http.StatusOK || !strings.Contains(body, "hello from the repo") {
			t.Fatalf("git/file ref=HEAD: %d %s", rec.Code, body)
		}
	})
}
