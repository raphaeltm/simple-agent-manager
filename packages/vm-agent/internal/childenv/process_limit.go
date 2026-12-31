package childenv

import (
	"fmt"
	"strconv"
	"strings"
)

const (
	// ChatProcessLimitEnv is the agent setting that caps the processes of one chat on a person's own
	// Mac. The machine service resolves the number from its own setting file and passes it under this
	// name at every start of the chat's agent (internal/machine, accountLauncher.processLimitEntry).
	ChatProcessLimitEnv = "SAM_CHAT_PROCESS_LIMIT"
	// DefaultChatProcessLimit leaves room for a build and a booted simulator, and keeps one chat that
	// runs away far below the Mac's whole process table (kern.maxproc, 4000 on a default Mac). It caps
	// each chat, not the sum of them.
	DefaultChatProcessLimit uint64 = 1024
)

// ResolveChatProcessLimit turns the setting, read from source (named in the note), into the number a
// chat gets. An empty value is the
// default. A value that is not a whole number above zero is the default too, never "no limit". A
// value above ceiling (the most this account may have, when known; 0 when not) is lowered to it.
// The note says what was changed and why, for the log; it is empty when the value was used as given.
func ResolveChatProcessLimit(source, raw string, ceiling uint64) (uint64, string) {
	limit, note := DefaultChatProcessLimit, ""
	if value := strings.TrimSpace(raw); value != "" {
		parsed, err := strconv.ParseUint(value, 10, 64)
		if err != nil || parsed == 0 {
			note = fmt.Sprintf("%s holds %q, not a whole number above zero; using the default %d", source, raw, DefaultChatProcessLimit)
		} else {
			limit = parsed
		}
	}
	if ceiling > 0 && limit > ceiling {
		note = strings.TrimPrefix(note+"; ", "; ") + fmt.Sprintf("%d is above the %d processes this account may have; using %d", limit, ceiling, ceiling)
		limit = ceiling
	}
	return limit, note
}
