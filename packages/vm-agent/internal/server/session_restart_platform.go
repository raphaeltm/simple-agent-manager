package server

import goruntime "runtime"

// fullRestartRecovery is off on an own Mac, which keeps how chats came back before: each attempt
// reopens the conversation, and nothing more. It has no fresh start as a last resort, SAM is not told
// of a turn the restart cut off, and a chat that was given up is not started again by its next
// prompt. None of that is proven on a Mac yet; tasks/backlog/2026-12-28-mac-restart-restore.md
// tracks lifting it.
var fullRestartRecovery = goruntime.GOOS != "darwin"
