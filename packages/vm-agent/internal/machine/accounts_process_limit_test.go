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
	withCeiling(t, 2666)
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
	// The settings file is the agent's whole environment (agentCommand), and only the service writes
	// it, so the limit appears in it once, with the service's value, and nothing else can name it.
	cmd, secret, err := accountLauncher{r.layout}.agentCommand(0, t.TempDir(), "/bin/true", env)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { secret.Close() })
	var limits []string
	for _, entry := range cmd.Env {
		if strings.HasPrefix(entry, "SAM_CHAT_PROCESS_LIMIT=") {
			limits = append(limits, entry)
		}
	}
	if !slices.Equal(limits, []string{"SAM_CHAT_PROCESS_LIMIT=1500"}) || !slices.Contains(cmd.Env, "WORKSPACE_ID=WS2") {
		t.Fatalf("the agent's environment holds %v for its limit, want only the service's:\n%v", limits, cmd.Env)
	}
	for workspace, limit := range map[string]string{"WS1": "1024", "WS2": "1500"} {
		want := `msg="machine: chat process limit" workspaceId=` + workspace + ` user=_samws0 limit=` + limit
		if !strings.Contains(logged.String(), want) {
			t.Errorf("the machine log lacks %q:\n%s", want, logged.String())
		}
	}
}

// A setting that is not a whole number above zero gives the default, never no limit, and the machine
// log says so.
func TestABadChatProcessLimitSettingGivesTheDefault(t *testing.T) {
	withCeiling(t, 2666)
	logged := &lockedBuffer{}
	was := slog.Default()
	t.Cleanup(func() { slog.SetDefault(was) })
	slog.SetDefault(slog.New(slog.NewTextHandler(logged, nil)))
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
	if want := `level=WARN msg="machine: chat process limit" workspaceId=WS1 user=_samws0 limit=1024 note=`; strings.Count(logged.String(), want) != 3 {
		t.Errorf("want 3 warnings %q for the bad settings, got:\n%s", want, logged.String())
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

// A setting above what one account may have on the machine is lowered to it, and the machine log says
// the number the chat actually gets.
func TestAChatProcessLimitAboveTheMachinesIsLowered(t *testing.T) {
	logged := &lockedBuffer{}
	was := slog.Default()
	t.Cleanup(func() { slog.SetDefault(was) })
	slog.SetDefault(slog.New(slog.NewTextHandler(logged, nil)))
	withCeiling(t, 900)

	r := newMacRig(t)
	accounts := accountLauncher{r.layout}
	if err := os.WriteFile(r.layout.chatProcessLimitFile(), []byte("2000"), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := accounts.processLimitEntry("WS1", 0); got != "SAM_CHAT_PROCESS_LIMIT=900" {
		t.Errorf("a setting above the machine's 900 gave %s", got)
	}
	if want := `level=WARN msg="machine: chat process limit" workspaceId=WS1 user=_samws0 limit=900 note=`; !strings.Contains(logged.String(), want) {
		t.Errorf("the machine log lacks %q:\n%s", want, logged.String())
	}
	// control: a setting below the machine's is used as given, without a warning
	if err := os.WriteFile(r.layout.chatProcessLimitFile(), []byte("800"), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := accounts.processLimitEntry("WS2", 0); got != "SAM_CHAT_PROCESS_LIMIT=800" {
		t.Errorf("a setting below the machine's gave %s", got)
	}
	if want := `level=INFO msg="machine: chat process limit" workspaceId=WS2 user=_samws0 limit=800`; !strings.Contains(logged.String(), want) {
		t.Errorf("the machine log lacks %q:\n%s", want, logged.String())
	}
}

// withCeiling fixes what one account may have on the machine for one test, so its expectations do
// not depend on the host's limits.
func withCeiling(t *testing.T, ceiling uint64) {
	t.Helper()
	was := perUserProcessCeiling
	t.Cleanup(func() { perUserProcessCeiling = was })
	perUserProcessCeiling = func() uint64 { return ceiling }
}
