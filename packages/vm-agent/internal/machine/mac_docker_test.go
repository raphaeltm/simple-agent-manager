package machine

import (
	"encoding/xml"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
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

// Only the owner's own command switches Docker on, so a chat has nothing of it before.
func TestAMacChatHasDockerOnlyWhenItIsOn(t *testing.T) {
	r := newMacRig(t)
	accounts, d := accountLauncher{r.layout}, macDocker{r.layout}
	slot, _, err := r.slots.allocate(createRequest{WorkspaceID: "WS1", ProjectID: "P"})
	if err != nil {
		t.Fatal(err)
	}
	told := func() string {
		at, err := accounts.Prepare(r.layout.SlotDir("WS1"))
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
	for _, want := range []string{"DOCKER_HOST=unix://" + d.socket(), "COMPOSE_PROJECT_NAME=chat0", ":" + d.client() + ":"} {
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

func TestTheContainersOfAChatAreFound(t *testing.T) {
	facts := strings.Join([]string{
		"own-compose|chat1",
		"own-compose-volume|chat1|/var/lib/docker/volumes/chat1_data/_data",
		"own-folder|<no value>|/data|/opt/sam/chats/1/work/site",
		"whole-folder||/opt/sam/chats/1",
		"neighbour|chat12|/opt/sam/chats/12/work",
		"other||/opt/sam/chats/2/work|/opt/sam/chats/10",
		"unknown|",
		"", "broken",
	}, "\n")
	got := containersOf(facts, 1, "/opt/sam/chats/1")
	if want := []string{"own-compose", "own-compose-volume", "own-folder", "whole-folder"}; !slices.Equal(got, want) {
		t.Errorf("got %v, want %v", got, want)
	}
}

// After an update of SAM the definition names the new programs, and keeps what the owner chose.
func TestAnUpdateRenewsDockersProgramsOnlyWhenItIsOn(t *testing.T) {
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
	if err := runFor(cmd, 100*time.Millisecond); err == nil || time.Since(began) > 10*time.Second {
		t.Errorf("%v after %s", err, time.Since(began))
	}
	if err := runFor(exec.Command("/bin/sh", "-c", "exit 0"), time.Minute); err != nil {
		t.Error(err)
	}
}

func TestTheOwnerSwitchesDockerOn(t *testing.T) {
	layout := Layout{Root: t.TempDir()}
	for _, args := range [][]string{nil, {"start"}, {"on", "more"}, {"on", "--cpus", "x"}, {"off"}} {
		if err := dockerCommand(t.Context(), layout, args); err == nil {
			t.Errorf("%v was accepted", args)
		}
	}
	if entries, err := os.ReadDir(filepath.Join(layout.Root)); err != nil || len(entries) > 0 {
		t.Errorf("something was changed: %v %v", entries, err)
	}
}
