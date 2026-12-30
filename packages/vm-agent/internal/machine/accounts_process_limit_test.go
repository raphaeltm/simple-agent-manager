package machine

import (
	"log/slog"
	"os"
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
}

func TestServiceChatProcessLimit(t *testing.T) {
	for _, tc := range []struct {
		raw     string
		ceiling uint64
		want    uint64
	}{
		{"", 2666, 1024},
		{"300", 2666, 300},
		{"0", 2666, 1024},
		{"-1", 2666, 1024},
		{"none", 2666, 1024},
		{"5000", 2666, 2666},
		{"5000", 0, 5000},
	} {
		if got := serviceChatProcessLimit(tc.raw, tc.ceiling); got != tc.want {
			t.Errorf("serviceChatProcessLimit(%q, %d) = %d, want %d", tc.raw, tc.ceiling, got, tc.want)
		}
	}
}
