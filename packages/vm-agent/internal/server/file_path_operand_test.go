package server

import (
	"bytes"
	"context"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// The file listing and upload must read every caller path as a path, including one whose name
// starts with "-". These run the real handlers and the real find, mkdir and tee, on the
// standalone runtime and through docker exec in a devcontainer.

func mustMkdir(t *testing.T, path string) {
	t.Helper()
	if err := os.MkdirAll(path, 0o755); err != nil {
		t.Fatal(err)
	}
}

func mustWrite(t *testing.T, path, content string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestFileListReadsALeadingDashDirectoryAsAPath(t *testing.T) {
	forEachConfinementRuntime(t, func(t *testing.T, f confinementFixture) {
		mustMkdir(t, filepath.Join(f.repo, "-dir"))
		mustWrite(t, filepath.Join(f.repo, "-dir", "-inner.txt"), "dash file\n")
		mustWrite(t, filepath.Join(f.repo, "-dir", "plain.txt"), "plain\n")

		rec := f.get(t, "files/list", map[string]string{"path": "-dir"})
		body := bodyOf(t, rec)
		if rec.Code != http.StatusOK {
			t.Fatalf("list -dir: %d %s", rec.Code, body)
		}
		for _, name := range []string{`"-inner.txt"`, `"plain.txt"`} {
			if !strings.Contains(body, name) {
				t.Fatalf("list -dir is missing %s: %s", name, body)
			}
		}
		// Control: an ordinary directory lists as before.
		sub := f.get(t, "files/list", map[string]string{"path": "sub"})
		if subBody := bodyOf(t, sub); sub.Code != http.StatusOK || !strings.Contains(subBody, `"ok.txt"`) {
			t.Fatalf("list sub: %d %s", sub.Code, subBody)
		}
		// A file whose name starts with "-" is still read as a path.
		raw := f.get(t, "files/raw", map[string]string{"path": "-dir/-inner.txt"})
		if rawBody := bodyOf(t, raw); raw.Code != http.StatusOK || !strings.Contains(rawBody, "dash file") {
			t.Fatalf("raw -dir/-inner.txt: %d %s", raw.Code, rawBody)
		}
		// The teammate's confined listing reads it the same way.
		conf := f.get(t, "files/list", confined(map[string]string{"path": "-dir"}))
		if confBody := bodyOf(t, conf); conf.Code != http.StatusOK || !strings.Contains(confBody, `"-inner.txt"`) {
			t.Fatalf("confined list -dir: %d %s", conf.Code, confBody)
		}
	})
}

// find also starts its expression at a bare "!" or "(", with no dash.
func TestFileListReadsBangAndParenDirectoriesAsPaths(t *testing.T) {
	forEachConfinementRuntime(t, func(t *testing.T, f confinementFixture) {
		for _, name := range []string{"!", "(", ")", ","} {
			mustMkdir(t, filepath.Join(f.repo, name))
			mustWrite(t, filepath.Join(f.repo, name, "inner.txt"), "x\n")
			rec := f.get(t, "files/list", map[string]string{"path": name})
			if body := bodyOf(t, rec); rec.Code != http.StatusOK || !strings.Contains(body, `"inner.txt"`) {
				t.Fatalf("list %q: %d %s", name, rec.Code, body)
			}
		}
	})
}

func TestFileListTreatsAnOptionShapedPathAsAName(t *testing.T) {
	forEachConfinementRuntime(t, func(t *testing.T, f confinementFixture) {
		// A directory with an option's name lists its contents.
		mustMkdir(t, filepath.Join(f.repo, "-delete"))
		mustWrite(t, filepath.Join(f.repo, "-delete", "kept.txt"), "kept\n")
		rec := f.get(t, "files/list", map[string]string{"path": "-delete"})
		if body := bodyOf(t, rec); rec.Code != http.StatusOK || !strings.Contains(body, `"kept.txt"`) {
			t.Fatalf("list -delete: %d %s", rec.Code, body)
		}
		for _, path := range []string{"-fprint", "-newer"} {
			rec := f.get(t, "files/list", map[string]string{"path": path})
			// No such directory: find fails on the missing path, and nothing else happens.
			if rec.Code != http.StatusInternalServerError {
				t.Fatalf("list %q: %d %s, want 500 for a directory that does not exist", path, rec.Code, bodyOf(t, rec))
			}
		}
		if _, err := os.Stat(filepath.Join(f.repo, "-delete", "kept.txt")); err != nil {
			t.Fatalf("-delete/kept.txt is gone after listing it: %v", err)
		}
		for _, name := range []string{"README.md", "sub", "abs-link", ".git"} {
			if _, err := os.Lstat(filepath.Join(f.repo, name)); err != nil {
				t.Fatalf("%s is gone after listing option-shaped paths: %v", name, err)
			}
		}
		if _, err := os.Stat(filepath.Join(f.repo, "-maxdepth")); err == nil {
			t.Fatal("listing an option-shaped path wrote a file")
		}
		// Liveness: the listing itself still works in the same workspace.
		live := f.get(t, "files/list", map[string]string{"path": "."})
		if body := bodyOf(t, live); live.Code != http.StatusOK || !strings.Contains(body, `"README.md"`) {
			t.Fatalf("list .: %d %s", live.Code, body)
		}
	})
}

// The teammate's confined listing already reaches find as a resolved absolute path; it must not
// change. On a VM the unconfined dash path reaches find with the "./" prefix.
func TestFileListPathOperandOnAVM(t *testing.T) {
	f := newConfinementFixture(t, confinementDevcontainer)
	mustMkdir(t, filepath.Join(f.repo, "-dir"))
	if rec := f.get(t, "files/list", map[string]string{"path": "-dir"}); rec.Code != http.StatusOK {
		t.Fatalf("list -dir: %d %s", rec.Code, bodyOf(t, rec))
	}
	if rec := f.get(t, "files/list", confined(map[string]string{"path": "sub"})); rec.Code != http.StatusOK {
		t.Fatalf("confined list sub: %d %s", rec.Code, bodyOf(t, rec))
	}
	resolved, err := filepath.EvalSymlinks(f.repo)
	if err != nil {
		t.Fatal(err)
	}
	prefix := "exec -i -u node -w " + f.repo + " " + confinementContainerID + " "
	calls := f.dockerCalls()
	for _, want := range []string{
		prefix + "find ./-dir -maxdepth 1 ",
		prefix + "realpath . ./sub",
		prefix + "find " + resolved + "/sub -maxdepth 1 ",
	} {
		if !slices.ContainsFunc(calls, func(call string) bool { return strings.HasPrefix(call, want) }) {
			t.Fatalf("missing docker call starting %q in %q", want, calls)
		}
	}
}

func TestFindStartingPoint(t *testing.T) {
	for path, want := range map[string]string{
		"-dir":      "./-dir",
		"-":         "./-",
		"!":         "./!",
		"(":         "./(",
		"!x":        "!x",
		")":         ")",
		"sub":       "sub",
		".":         ".",
		"/abs/-dir": "/abs/-dir",
		"./-dir":    "./-dir",
	} {
		if got := findStartingPoint(path); got != want {
			t.Fatalf("findStartingPoint(%q) = %q, want %q", path, got, want)
		}
	}
}

func (f confinementFixture) upload(t *testing.T, destination, name, content string) *httptest.ResponseRecorder {
	t.Helper()
	var body bytes.Buffer
	form := multipart.NewWriter(&body)
	if err := form.WriteField("destination", destination); err != nil {
		t.Fatal(err)
	}
	part, err := form.CreateFormFile("files", name)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := part.Write([]byte(content)); err != nil {
		t.Fatal(err)
	}
	if err := form.Close(); err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, "/workspaces/"+confinementWorkspaceID+"/files/upload", &body)
	req.Header.Set("Content-Type", form.FormDataContentType())
	req.AddCookie(&http.Cookie{Name: "session", Value: f.cookie})
	rec := httptest.NewRecorder()
	f.handler.ServeHTTP(rec, req)
	return rec
}

func TestFileUploadReadsALeadingDashDestinationAsAPath(t *testing.T) {
	for _, bin := range []string{"/usr/bin/mkdir", "/usr/bin/tee"} {
		if _, err := os.Stat(bin); err != nil {
			t.Skipf("%s is required: %v", bin, err)
		}
	}
	forEachConfinementRuntime(t, func(t *testing.T, f confinementFixture) {
		rec := f.upload(t, "-uploads/-m777", "note.txt", "uploaded\n")
		if rec.Code != http.StatusOK {
			t.Fatalf("upload into -uploads/-m777: %d %s", rec.Code, bodyOf(t, rec))
		}
		data, err := os.ReadFile(filepath.Join(f.repo, "-uploads", "-m777", "note.txt"))
		if err != nil || string(data) != "uploaded\n" {
			t.Fatalf("uploaded file: %q %v", data, err)
		}
		// Control: an ordinary destination works as before.
		if rec := f.upload(t, "uploads", "plain.txt", "plain\n"); rec.Code != http.StatusOK {
			t.Fatalf("upload into uploads: %d %s", rec.Code, bodyOf(t, rec))
		}
		if _, err := os.Stat(filepath.Join(f.repo, "uploads", "plain.txt")); err != nil {
			t.Fatal(err)
		}
	})
}

// The Mac branch lists through Go, not find, and is unchanged: a dash directory joins onto the
// working directory as a path. This is a control for code this change does not touch; the
// darwin-only branch of listDirectory cannot run on the Linux test runners.
func TestLocalDirectoryListReadsALeadingDashDirectory(t *testing.T) {
	dir := t.TempDir()
	mustMkdir(t, filepath.Join(dir, "-dir"))
	mustWrite(t, filepath.Join(dir, "-dir", "-inner.txt"), "x")
	out, err := localDirectoryList(context.Background(), fromWorkDir(dir, "-dir"))
	if err != nil || !strings.Contains(out, "\t-inner.txt\n") {
		t.Fatalf("localDirectoryList: %q %v", out, err)
	}
}
