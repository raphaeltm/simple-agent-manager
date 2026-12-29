package machine

import (
	"bufio"
	"bytes"
	"errors"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// A confined teammate read checks that the folder it reads from is the one this chat was told
// (server/file_confinement.go, confinedWorkDir). That check is only sound if the folder SAM tells
// a Mac chat is already its real path: under the chats folder, not through the slot's own folder,
// and with no link anywhere in it below the machine's root. (The machine's root on a Mac is the
// fixed /opt/sam; this test resolves its temporary root first.)
func TestAMacChatIsToldAWorkingTreeWithNoLinkInIt(t *testing.T) {
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	layout := Layout{Root: root}
	if err := errors.Join(layout.create(), os.Mkdir(layout.Chats(), 0o711)); err != nil {
		t.Fatal(err)
	}
	r := newRigAt(t, macLauncher{&stubLauncher{servers: map[string]*httptest.Server{}}, accountLauncher{layout}}, layout)
	r.create(t, "WS1")
	r.runs(t, "WS1")

	env, err := os.ReadFile(layout.SlotEnv("WS1"))
	if err != nil {
		t.Fatal(err)
	}
	told := map[string]string{}
	for lines := bufio.NewScanner(bytes.NewReader(env)); lines.Scan(); {
		if key, value, ok := strings.Cut(lines.Text(), "="); ok && (key == "CONTAINER_WORK_DIR" || key == "WORKSPACE_DIR") {
			told[key] = value
		}
	}
	work := told["CONTAINER_WORK_DIR"]
	if work == "" || told["WORKSPACE_DIR"] != work {
		t.Fatalf("the chat is told %q", told)
	}
	if !filepath.IsAbs(work) || filepath.Clean(work) != work {
		t.Fatalf("not a clean absolute path: %q", work)
	}
	if rel, err := filepath.Rel(layout.Chats(), work); err != nil || strings.HasPrefix(rel, "..") {
		t.Fatalf("%q is not in the chats folder %q", work, layout.Chats())
	}
	if strings.HasPrefix(work, layout.SlotDir("WS1")+string(filepath.Separator)) {
		t.Fatalf("%q goes through the slot's link", work)
	}
	if resolved, err := filepath.EvalSymlinks(work); err != nil || resolved != work {
		t.Fatalf("%q resolves to %q (%v)", work, resolved, err)
	}
}
