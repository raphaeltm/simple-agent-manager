package server

// fullRestartRecovery is on only on a rented VM. On someone's own machine, Linux or Mac
// (RESUME_SESSIONS_ON_START), chats come back as before: each attempt reopens the conversation, and
// nothing more. There is no fresh start as a last resort (a chat with no conversation stays
// unregistered), SAM is not told of a turn the restart cut off, and a chat that was given up is not started again by its next prompt. None of that is proven
// on an own machine yet; tasks/backlog/2026-12-28-own-machine-restart-restore.md tracks lifting it.
func (s *Server) fullRestartRecovery() bool {
	return s.config != nil && !s.config.ResumeSessionsOnStart
}
