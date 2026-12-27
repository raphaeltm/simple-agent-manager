package acp

import (
	"strings"

	acpsdk "github.com/coder/acp-go-sdk"
)

// SetNextPromptNote gives the agent text with the next prompt it accepts, once. A resumed session
// gets no prompt of its own, so this is how it learns something about its restored machine. The
// note is not shown in the chat.
func (h *SessionHost) SetNextPromptNote(note string) {
	h.nextPromptNote.Store(&note)
}

// withNextPromptNote appends the pending note. A slash command is left alone, because an agent
// may only recognize it when it is the whole prompt; the note waits for the prompt after it.
func (h *SessionHost) withNextPromptNote(blocks []acpsdk.ContentBlock, firstText string) []acpsdk.ContentBlock {
	if strings.HasPrefix(strings.TrimSpace(firstText), "/") {
		return blocks
	}
	note := h.nextPromptNote.Swap(nil)
	if note == nil || *note == "" {
		return blocks
	}
	return append(append([]acpsdk.ContentBlock(nil), blocks...), acpsdk.TextBlock(*note))
}
