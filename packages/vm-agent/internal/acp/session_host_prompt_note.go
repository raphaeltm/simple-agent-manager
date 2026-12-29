package acp

import (
	"strings"

	acpsdk "github.com/coder/acp-go-sdk"
)

type pendingPromptNote struct {
	text            string
	includeCommands bool
}

// SetNextPromptNote gives the agent text with the next prompt it invokes, once. A resumed session
// gets no prompt of its own, so this is how it learns something about its restored machine. The
// note is not shown in the chat. Startup instructions also accompany slash commands; optional
// machine notes retain the default of waiting until after a slash command.
func (h *SessionHost) SetNextPromptNote(note string, includeCommands ...bool) {
	if strings.TrimSpace(note) == "" {
		return
	}
	// A repeated start must not replace the machine warning already awaiting a prompt.
	pending := &pendingPromptNote{text: note, includeCommands: len(includeCommands) > 0 && includeCommands[0]}
	h.nextPromptNote.CompareAndSwap(nil, pending)
}

// withNextPromptNote appends the pending note. A slash command is left alone, because an agent
// may only recognize it when it is the whole prompt; the note waits for the prompt after it.
func (h *SessionHost) withNextPromptNote(blocks []acpsdk.ContentBlock, firstText string) []acpsdk.ContentBlock {
	pending := h.nextPromptNote.Load()
	if pending == nil || (!pending.includeCommands && strings.HasPrefix(strings.TrimSpace(firstText), "/")) {
		return blocks
	}
	note := h.nextPromptNote.Swap(nil)
	if note == nil {
		return blocks
	}
	return append(append([]acpsdk.ContentBlock(nil), blocks...), acpsdk.TextBlock(note.text))
}
