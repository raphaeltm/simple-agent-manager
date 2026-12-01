package acp

import (
	"context"
	"testing"

	acpsdk "github.com/coder/acp-go-sdk"
)

func TestFailedStartupRetirementFencesAdmission(t *testing.T) {
	t.Run("selection", func(t *testing.T) {
		host := &SessionHost{status: HostError}
		if !host.RetireFailedStartup() {
			t.Fatal("empty failed startup did not retire")
		}
		if _, admitted := host.beginAgentSelection("openai-codex"); admitted {
			t.Fatal("retired startup admitted viewer restart")
		}
	})
	t.Run("prompt", func(t *testing.T) {
		host := &SessionHost{status: HostError}
		if !host.RetireFailedStartup() {
			t.Fatal("empty failed startup did not retire")
		}
		if _, admitted := host.beginPromptForDelivery(context.Background(), nil, "", nil); admitted {
			t.Fatal("retired startup admitted prompt")
		}
	})
}

func TestStartupRetirementPreservesOrdinaryRecovery(t *testing.T) {
	for _, tc := range []struct {
		name      string
		status    SessionHostStatus
		sessionID string
	}{
		{"ready session", HostReady, "saved-acp"},
		{"selection already restarted", HostStarting, ""},
		{"existing failed session", HostError, "saved-acp"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			host := &SessionHost{status: tc.status, sessionID: acpsdk.SessionId(tc.sessionID)}
			if host.RetireFailedStartup() {
				t.Fatal("retirement claimed a nonempty or starting host")
			}
		})
	}
	// An ordinary recoverable error is not automatically retired.
	host := &SessionHost{status: HostError}
	if _, admitted := host.beginAgentSelection("openai-codex"); !admitted {
		t.Fatal("ordinary failed host lost interactive recovery")
	}
}
