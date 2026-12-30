package machine

import (
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"strconv"

	"github.com/workspace/vm-agent/internal/childenv"
)

// chatProcessLimitFile holds the number of processes each chat's account may run at once on a Mac,
// when someone set one. The state folder is closed to everyone but root (Layout.create), so only root
// can write it. SAM reads it at every start of a chat's agent, so a new value reaches a chat when its
// agent next starts, without a restart of the service.
func (l Layout) chatProcessLimitFile() string { return filepath.Join(l.State(), "chat-process-limit") }

// perUserProcessCeiling is what one account may have on this machine, read at every start; tests
// replace it to reach the clamp on any platform.
var perUserProcessCeiling = childenv.PerUserProcessCeiling

// chatProcessLimit resolves the setting: no file, one that cannot be read, or one that holds no whole
// number above zero gives the default, never none, and a number above what one account may have is
// lowered to it (childenv.ResolveChatProcessLimit). The note says what was changed, for the log.
func (a accountLauncher) chatProcessLimit() (uint64, string) {
	file := a.layout.chatProcessLimitFile()
	raw, err := os.ReadFile(file)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		limit, note := childenv.ResolveChatProcessLimit(file, "", perUserProcessCeiling())
		return limit, joinNotes(file+" cannot be read ("+err.Error()+"); using the default", note)
	}
	return childenv.ResolveChatProcessLimit(file, string(raw), perUserProcessCeiling())
}

func joinNotes(first, second string) string {
	if second == "" {
		return first
	}
	return first + "; " + second
}

// processLimitEntry is the chat's process limit for its agent's settings, which the agent sets on
// itself before it starts anything (main.limitChatProcesses). It logs the limit once at every start of
// the chat's agent, so the machine log says what a chat that looks stuck was allowed.
func (a accountLauncher) processLimitEntry(workspaceID string, number int) string {
	limit, note := a.chatProcessLimit()
	attrs := []any{"workspaceId", workspaceID, "user", accountName(number), "limit", limit}
	if note != "" {
		slog.Warn("machine: chat process limit", append(attrs, "note", note)...)
	} else {
		slog.Info("machine: chat process limit", attrs...)
	}
	return childenv.ChatProcessLimitEnv + "=" + strconv.FormatUint(limit, 10)
}
