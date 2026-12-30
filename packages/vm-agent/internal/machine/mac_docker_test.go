package machine

import (
	"context"
	"encoding/xml"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestDockerSettings(t *testing.T) {
	for _, c := range []struct {
		chosen       dockerSettings
		cpus, memory int
		want         dockerSettings
		refused      bool
	}{
		{chosen: dockerSettings{}, cpus: 10, memory: 16, want: dockerSettings{5, 4, 60}},
		{chosen: dockerSettings{}, cpus: 8, memory: 8, want: dockerSettings{4, 2, 60}},
		{chosen: dockerSettings{}, cpus: 16, memory: 128, want: dockerSettings{8, 8, 60}},
		{chosen: dockerSettings{CPUs: 1, MemoryGB: 12, DiskGB: 200}, cpus: 10, memory: 16, want: dockerSettings{1, 12, 200}},
		{chosen: dockerSettings{CPUs: 11}, cpus: 10, memory: 16, refused: true},
		{chosen: dockerSettings{CPUs: -1}, cpus: 10, memory: 16, refused: true},
		{chosen: dockerSettings{MemoryGB: 16}, cpus: 10, memory: 16, refused: true},
		{chosen: dockerSettings{MemoryGB: 1}, cpus: 10, memory: 16, refused: true},
		{chosen: dockerSettings{DiskGB: 5}, cpus: 10, memory: 16, refused: true},
	} {
		got, err := c.chosen.complete(c.cpus, c.memory)
		if (err != nil) != c.refused || (err == nil && got != c.want) {
			t.Errorf("%+v on %d processors and %d GB: %+v %v", c.chosen, c.cpus, c.memory, got, err)
		}
	}
}

func TestWhatTheOwnerDoesNotNameStays(t *testing.T) {
	if got := (dockerSettings{MemoryGB: 6}).or(dockerSettings{4, 8, 100}); got != (dockerSettings{4, 6, 100}) {
		t.Errorf("%+v", got)
	}
}

// Only the owner's own command switches Docker on, so a chat has nothing of it before.
func TestAMacChatHasDockerOnlyWhenItIsOn(t *testing.T) {
	r := newMacRig(t)
	accounts, d := accountLauncher{r.layout}, macDocker{r.layout}
	slot, _, err := r.slots.allocate(createRequest{WorkspaceID: "WS1", ProjectID: "P"})
	if err != nil {
		t.Fatal(err)
	}
	told := func() string {
		at, err := accounts.Prepare(t.Context(), r.layout.SlotDir("WS1"))
		if err != nil {
			t.Fatal(err)
		}
		return strings.Join(r.slots.environment(slot, at), "\n")
	}
	if off := told(); strings.Contains(off, "DOCKER") || strings.Contains(off, "COMPOSE") || strings.Contains(off, d.root()) {
		t.Errorf("Docker is off, and the chat is told of it:\n%s", off)
	}
	if err := writeJSONFile(d.settingsFile(), dockerSettings{4, 4, 60}); err != nil {
		t.Fatal(err)
	}
	on := told()
	for _, want := range []string{"DOCKER_HOST=unix://" + d.socket(), "COMPOSE_PROJECT_NAME=chat-ws1", ":" + d.client() + ":/opt/homebrew/bin:"} {
		if !strings.Contains(on, want) {
			t.Errorf("Docker is on, and the chat is not told %s:\n%s", want, on)
		}
	}
}

func TestDockersServiceRunsAsItsOwnUserAndSharesOnlyTheChats(t *testing.T) {
	d := macDocker{Layout{Root: "/opt/sam"}}
	definition := d.definition(dockerSettings{CPUs: 3, MemoryGB: 5, DiskGB: 70})
	var texts []string
	for reader := xml.NewDecoder(strings.NewReader(definition)); ; {
		token, err := reader.Token()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			t.Fatalf("not a property list: %v\n%s", err, definition)
		}
		if text, ok := token.(xml.CharData); ok && strings.TrimSpace(string(text)) != "" {
			texts = append(texts, string(text))
		}
	}
	after := func(key string) string {
		at := slices.Index(texts, key)
		if at < 0 || at+1 == len(texts) {
			t.Fatalf("no %s in %q", key, texts)
		}
		return texts[at+1]
	}
	for key, want := range map[string]string{"UserName": "_samws1001", "GroupName": "_samws1001", "--cpu": "3", "--memory": "5",
		"--disk": "70", "--mount": "/opt/sam/chats:w", "HOME": d.home(), "COLIMA_HOME": d.run(), "Umask": "23"} {
		if got := after(key); got != want {
			t.Errorf("%s is %q, want %q", key, got, want)
		}
	}
	mounts := 0
	for _, text := range texts {
		if text == "--mount" {
			mounts++
		}
	}
	if mounts != 1 {
		t.Errorf("%d folders are shared with Docker", mounts)
	}
}

func id(digit string) string { return strings.Repeat(digit, 64) }

func TestTheContainersOfAChatAreFound(t *testing.T) {
	facts := strings.Join([]string{
		id("a") + "|chat-ws1|",
		id("b") + "|chat-ws1|chat-ws1_data",
		id("c") + "||data,/opt/sam/chats/1/work/site",
		id("d") + "||/opt/sam/chats/1",
		id("e") + "|chat-ws12|/opt/sam/chats/12/work",
		id("f") + "||/opt/sam/chats/2/work,/opt/sam/chats/10",
		id("0") + "||",
		"--all|chat-ws1|", "", "broken",
	}, "\n")
	got := containersOf(facts, "chat-ws1", "/opt/sam/chats/1")
	if want := []string{id("a"), id("b"), id("c"), id("d")}; !slices.Equal(got, want) {
		t.Errorf("got %v, want %v", got, want)
	}
}

// One step that fails keeps the others from nothing, and is told, so that the next chat tries again.
func TestWhatAChatLeftInDockerIsDeleted(t *testing.T) {
	var asked []string
	fails := ""
	ask := func(_ context.Context, args ...string) (string, error) {
		line := strings.Join(args, " ")
		asked = append(asked, line)
		switch {
		case fails != "" && strings.HasPrefix(line, fails):
			return "", errors.New("no answer")
		case args[0] == "ps":
			return id("a") + "|chat-ws1|\n" + id("b") + "|chat-ws2|", nil
		case strings.HasPrefix(line, "volume ls"):
			return "chat-ws1_data", nil
		}
		return "", nil
	}
	listing := "ps --all --no-trunc --format " + containerFacts
	mine := " ls --quiet --filter label=com.docker.compose.project=chat-ws1"
	for _, c := range []struct {
		fails string
		want  []string
	}{
		{"", []string{listing, "rm --force --volumes " + id("a"), "volume" + mine, "volume rm chat-ws1_data", "network" + mine}},
		{"rm", []string{listing, "rm --force --volumes " + id("a"), "volume" + mine, "volume rm chat-ws1_data", "network" + mine}},
		{"ps", []string{listing, "volume" + mine, "volume rm chat-ws1_data", "network" + mine}},
	} {
		asked, fails = nil, c.fails
		if err := deleteContainers(t.Context(), ask, "chat-ws1", "/opt/sam/chats/1"); (err != nil) != (c.fails != "") {
			t.Errorf("%q fails: %v", c.fails, err)
		}
		if !slices.Equal(asked, c.want) {
			t.Errorf("%q fails: asked %q, want %q", c.fails, asked, c.want)
		}
	}
}

// Docker does not run here, so nothing can be deleted, and the note for the next chat stays.
func TestWhatDockerCouldNotDeleteIsNotForgotten(t *testing.T) {
	d := macDocker{Layout{Root: t.TempDir()}}
	if err := d.layout.create(); err != nil {
		t.Fatal(err)
	}
	note := d.note(3)
	d.endContainers(t.Context(), 3, "01ABCDEFGHIJ")
	if exists(note) {
		t.Error("Docker is off, and there is a note")
	}
	if err := writeJSONFile(d.settingsFile(), dockerSettings{4, 4, 60}); err != nil {
		t.Fatal(err)
	}
	d.endContainers(t.Context(), 3, "01ABCDEFGHIJ")
	d.endContainers(t.Context(), 3, "01ABCDEFGHIJ") // its deletion tried again
	d.endContainers(t.Context(), 3, "01KLMNOPQR")   // the next chat with this number
	if d.finish(t.Context(), 3) {
		t.Error("Docker does not run, and nothing is left")
	}
	if project, err := os.ReadFile(note); err != nil || string(project) != "chat-cdefghij\nchat-klmnopqr\n" {
		t.Errorf("the note says %q (%v)", project, err)
	}
}

// A container of an earlier chat may come back with Docker, and would write in the next chat's files.
func TestANumberWaitsUntilDockerHasNothingOfItsLastChat(t *testing.T) {
	r := newMacRig(t)
	accounts, d := accountLauncher{r.layout}, macDocker{r.layout}
	number := func(id string) int {
		t.Helper()
		at, err := accounts.Prepare(t.Context(), r.layout.SlotDir(id))
		if err != nil {
			t.Fatal(err)
		}
		return at.UserID - firstUserID
	}
	if err := writeJSONFile(d.settingsFile(), dockerSettings{4, 4, 60}); err != nil {
		t.Fatal(err)
	}
	first := number("ENDED")
	d.endContainers(t.Context(), first, "ENDED") // Docker does not run here
	if left := accounts.leftNumbers(); len(left) != 0 || number("ENDED") != first {
		t.Errorf("the number of a chat that is still there: %v", left)
	}
	if err := os.Remove(r.layout.SlotDir("ENDED")); err != nil {
		t.Fatal(err)
	}
	if number("NEXT") == first {
		t.Error("the next chat got a folder that a container may still have")
	}
	if left := accounts.leftNumbers(); !slices.Equal(left, []int{first}) {
		t.Errorf("tries again for %v", left)
	}
	if err := os.Remove(d.note(first)); err != nil {
		t.Fatal(err)
	}
	if number("LATER") != first {
		t.Error("the number is not used again")
	}
}

func TestOnlyWhatATerminalMayShowIsPrinted(t *testing.T) {
	if got := printable("a\x1b[2Jb\r\nc\x07é"); got != "a[2Jb\ncé" {
		t.Errorf("%q", got)
	}
}

func TestAnAnswerHasALimit(t *testing.T) {
	said := capped{limit: 3}
	if _, err := said.Write([]byte("abc")); err != nil {
		t.Error(err)
	}
	if _, err := said.Write([]byte("d")); err == nil || said.String() != "abc" {
		t.Errorf("%q %v", said.String(), err)
	}
}

func TestAnUpdateInstallsNothingWhileDockerIsOff(t *testing.T) {
	layout := Layout{Root: t.TempDir()}
	if err := layout.create(); err != nil {
		t.Fatal(err)
	}
	if err := (macDocker{layout}).renew(t.Context()); err != nil {
		t.Errorf("Docker is off: %v", err)
	}
	if exists((macDocker{layout}).root()) {
		t.Error("something was installed")
	}
}

func TestDockersPinnedProgramsAreComplete(t *testing.T) {
	for _, file := range dockerDownloads {
		if len(file.SHA256) != 64 || !strings.HasPrefix(file.URL, "https://") || file.To == "" {
			t.Errorf("incomplete: %+v", file)
		}
	}
}

func TestACommandThatNeverEndsIsStopped(t *testing.T) {
	began := time.Now()
	cmd := accountLauncher{}.as(0, "/bin/sh", "-c", "sleep 60 & wait")
	cmd.SysProcAttr.Credential = nil
	if err := runFor(t.Context(), cmd, 100*time.Millisecond); err == nil || time.Since(began) > 10*time.Second {
		t.Errorf("%v after %s", err, time.Since(began))
	}
	if err := runFor(t.Context(), exec.Command("/bin/sh", "-c", "exit 0"), time.Minute); err != nil {
		t.Error(err)
	}
}

func TestTheOwnerSwitchesDockerOn(t *testing.T) {
	layout := Layout{Root: t.TempDir()}
	wrong := [][]string{nil, {"start"}, {"on", "more"}, {"on", "--cpus", "x"}, {"off", "more"}}
	if runtime.GOOS != "darwin" || os.Geteuid() != 0 {
		wrong = append(wrong, []string{"on"}, []string{"off"})
	}
	for _, args := range wrong {
		if err := dockerCommand(t.Context(), layout, args); err == nil {
			t.Errorf("%v was accepted", args)
		}
	}
	if entries, err := os.ReadDir(filepath.Join(layout.Root)); err != nil || len(entries) > 0 {
		t.Errorf("something was changed: %v %v", entries, err)
	}
}
