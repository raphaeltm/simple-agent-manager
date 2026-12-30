package machine

import (
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// A Mac chat's agent is told its process limit at every start, and the machine log says what it was.
// With no setting, that is the default, through the service's own resolver; a setting written while the
// chat sleeps reaches it when it wakes.
func TestAMacChatIsToldItsProcessLimitAtEachStart(t *testing.T) {
	logged := &lockedBuffer{}
	was := slog.Default()
	t.Cleanup(func() { slog.SetDefault(was) })
	slog.SetDefault(slog.New(slog.NewTextHandler(logged, nil)))

	r := newMacRig(t)
	r.asleep(t, "WS1") // started once, then asleep
	if err := os.WriteFile(r.layout.chatProcessLimitFile(), []byte("1500\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	r.wake(t, "WS2", "WS1", "proj-WS1")
	r.runs(t, "WS2")
	env, err := os.ReadFile(r.layout.SlotEnv("WS2"))
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(string(env)), "\n")
	if !slices.Contains(lines, "SAM_CHAT_PROCESS_LIMIT=1500") || !slices.Contains(lines, "WORKSPACE_ID=WS2") {
		t.Fatalf("the woken agent's settings lack the limit set while it slept:\n%s", env)
	}
	for workspace, limit := range map[string]string{"WS1": "1024", "WS2": "1500"} {
		want := `msg="machine: chat process limit" workspaceId=` + workspace + ` user=_samws0 limit=` + limit
		if !strings.Contains(logged.String(), want) {
			t.Errorf("the machine log lacks %q:\n%s", want, logged.String())
		}
	}
}

// A setting that is not a whole number above zero gives the default, never no limit.
func TestABadChatProcessLimitSettingGivesTheDefault(t *testing.T) {
	r := newMacRig(t)
	accounts := accountLauncher{r.layout}
	for _, value := range []string{"0", "-3", "lots", ""} {
		if err := os.WriteFile(r.layout.chatProcessLimitFile(), []byte(value), 0o600); err != nil {
			t.Fatal(err)
		}
		if got := accounts.processLimitEntry("WS1", 0); got != "SAM_CHAT_PROCESS_LIMIT=1024" {
			t.Errorf("setting %q gave %s", value, got)
		}
		if _, note := accounts.chatProcessLimit(); value != "" && !strings.Contains(note, r.layout.chatProcessLimitFile()) {
			t.Errorf("setting %q: the note %q does not name the file", value, note)
		}
	}
	if err := os.Remove(r.layout.chatProcessLimitFile()); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(r.layout.chatProcessLimitFile(), 0o700); err != nil { // cannot be read as a file
		t.Fatal(err)
	}
	if got := accounts.processLimitEntry("WS1", 0); got != "SAM_CHAT_PROCESS_LIMIT=1024" {
		t.Errorf("an unreadable setting gave %s", got)
	}
	if _, note := accounts.chatProcessLimit(); !strings.Contains(note, "cannot be read") {
		t.Errorf("an unreadable setting gave the note %q", note)
	}
}

// The agent's refusal when its process limit cannot be set (main.errChatProcessLimit) ends the chat's
// start with that reason, which the service logs and records as the chat's start error.
func TestARefusedProcessLimitIsTheChatsStartError(t *testing.T) {
	r := newRig(t, &stubLauncher{})
	log := r.layout.SlotLog("WSL")
	if err := os.MkdirAll(filepath.Dir(log), 0o700); err != nil {
		t.Fatal(err)
	}
	refusal := `{"level":"ERROR","msg":"Failed to start","error":"refusing to start: the chat's process limit is not in place: its process limit cannot be set to 1024: operation not permitted"}` + "\n"
	if err := os.WriteFile(log, []byte(refusal), 0o600); err != nil {
		t.Fatal(err)
	}
	err := r.slots.awaitAgent(t.Context(), "WSL", "127.0.0.1:1", 0)
	if err == nil || !strings.Contains(err.Error(), "the workspace agent did not start: refusing to start: the chat's process limit is not in place") {
		t.Fatalf("awaitAgent = %v, want the process limit refusal", err)
	}
}
