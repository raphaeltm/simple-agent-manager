package acp

import (
	"encoding/json"
	"strings"

	acpsdk "github.com/coder/acp-go-sdk"
)

type pendingPromptNote struct {
	text            string
	includeCommands bool
}

// SetNextPromptNote gives the agent text with the next prompt it invokes, once. A resumed session
// gets no prompt of its own, so this is how it learns something about its restored machine. The
// optional note is not shown in the chat. Startup instructions accompany slash commands; optional
// machine notes retain the default of waiting until after a slash command.
func (h *SessionHost) SetNextPromptNote(note string, startup ...bool) {
	if strings.TrimSpace(note) == "" {
		return
	}
	startupInstructions := len(startup) > 0 && startup[0]
	h.promptMu.Lock()
	defer h.promptMu.Unlock()
	// An admitted prompt may still abort without invoking the agent. Refuse duplicate setup
	// only after Run atomically consumed its input, before HostPrompting is published.
	if startupInstructions && h.promptInFlight && h.promptAttempt != nil && h.promptAttempt.invoked {
		return
	}
	// A repeated start must not replace the machine warning already awaiting a prompt.
	pending := &pendingPromptNote{text: note, includeCommands: startupInstructions}
	h.nextPromptNote.CompareAndSwap(nil, pending)
}

// withNextPromptNote appends the pending note while promptMu is held. A slash command is left alone, because an agent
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
	block := acpsdk.TextBlock(note.text)
	if note.includeCommands {
		block.Text.Meta = acpsdk.Meta{MetaOriginKey: json.RawMessage(`"system"`)}
	}
	return append(append([]acpsdk.ContentBlock(nil), blocks...), block)
}
