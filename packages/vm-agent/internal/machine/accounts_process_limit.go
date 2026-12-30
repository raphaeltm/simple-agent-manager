package machine

import (
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"strconv"

	"github.com/workspace/vm-agent/internal/childenv"
)

// perUserProcessCeiling is the most processes one account may run on this Mac; a chat's limit is
// never above it.
var perUserProcessCeiling = childenv.PerUserProcessCeiling()

// chatProcessLimitFile holds the number of processes each chat's account may run at once on a Mac,
// when someone set one. Only root can write it; SAM reads it at every start of a chat's agent, so a
// new value reaches a chat when it next starts, without a restart of the service.
func (l Layout) chatProcessLimitFile() string { return filepath.Join(l.State(), "chat-process-limit") }

// processLimitEntry is the chat's process limit for its agent's settings, which the agent sets on
// itself before it starts anything (main.limitChatProcesses). With no file, or one that cannot be read
// or holds no whole number above zero, the limit is the default, never none
// (childenv.ResolveChatProcessLimit). It logs the limit at every start of the chat's agent, so the
// machine log says what a chat that looks stuck was allowed.
func (a accountLauncher) processLimitEntry(workspaceID string, number int) string {
	raw, err := os.ReadFile(a.layout.chatProcessLimitFile())
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		slog.Warn("machine: the chat process limit setting cannot be read; using the default", "error", err)
		raw = nil
	}
	limit := serviceChatProcessLimit(string(raw), perUserProcessCeiling)
	slog.Info("machine: chat process limit", "workspaceId", workspaceID, "user", accountName(number), "limit", limit)
	return childenv.ChatProcessLimitEnv + "=" + strconv.FormatUint(limit, 10)
}

func serviceChatProcessLimit(raw string, ceiling uint64) uint64 {
	limit, note := childenv.ResolveChatProcessLimit(raw, ceiling)
	if note != "" {
		slog.Warn("machine: chat process limit setting not used as given", "note", note)
	}
	return limit
}
