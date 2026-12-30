package acp

import "testing"

// A process exit or a cancel can complete a prompt before HandlePrompt reports its start. Its
// OnTurnEnded has run already, so a start reported afterwards would stay on record as a turn in
// progress, and the next restart would continue a turn that had ended.
func TestATurnStartIsReportedOnlyWhileItsAttemptIsOpen(t *testing.T) {
	for name, c := range map[string]struct {
		terminal, housekeeping bool
		want                   int
	}{
		"open":         {want: 1},
		"ended first":  {terminal: true},
		"housekeeping": {housekeeping: true},
	} {
		t.Run(name, func(t *testing.T) {
			started := 0
			h := &SessionHost{config: SessionHostConfig{GatewayConfig: GatewayConfig{OnTurnStarted: func() { started++ }}}}
			attempt := &promptAttempt{terminal: c.terminal}
			attempt.housekeeping.Store(c.housekeeping)
			attempt.noteTurnStarted(h)
			if started != c.want {
				t.Errorf("the turn start was reported %d times, want %d", started, c.want)
			}
		})
	}
}
