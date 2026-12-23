package server

import (
	"encoding/json"
	"time"
)

// MessageType represents the type of WebSocket message
type MessageType string

const (
	MessageTypeSession MessageType = "session"
	MessageTypeError   MessageType = "error"

	MessageTypeSessionCreated MessageType = "session_created"
	MessageTypeSessionClosed  MessageType = "session_closed"

	MessageTypeSessionList       MessageType = "session_list"
	MessageTypeSessionReattached MessageType = "session_reattached"
	MessageTypeOutput            MessageType = "output"
	MessageTypePong              MessageType = "pong"
	MessageTypeScrollback        MessageType = "scrollback"
)

// BaseMessage is the common structure for all WebSocket messages
type BaseMessage struct {
	Type      MessageType     `json:"type"`
	SessionID string          `json:"sessionId,omitempty"`
	Data      json.RawMessage `json:"data,omitempty"`
}

// SessionReattachedMessage confirms session reattachment
type SessionReattachedMessage struct {
	SessionID        string `json:"sessionId"`
	WorkingDirectory string `json:"workingDirectory,omitempty"`
	Shell            string `json:"shell,omitempty"`
}

// ScrollbackMessage contains buffered output to replay on reconnect
type ScrollbackMessage struct {
	Data string `json:"data"`
}

// SessionInfo represents information about a terminal session
type SessionInfo struct {
	SessionID        string    `json:"sessionId"`
	Name             string    `json:"name,omitempty"`
	Status           string    `json:"status"` // "running" or "exited"
	WorkingDirectory string    `json:"workingDirectory,omitempty"`
	CreatedAt        time.Time `json:"createdAt"`
	LastActivityAt   time.Time `json:"lastActivityAt,omitempty"`
}

// SessionListMessage contains list of all sessions
type SessionListMessage struct {
	Sessions []SessionInfo `json:"sessions"`
}

// NewSessionListMessage creates a session list message
func NewSessionListMessage(sessions []SessionInfo) []byte {
	msg := BaseMessage{
		Type: MessageTypeSessionList,
	}
	data, _ := json.Marshal(SessionListMessage{
		Sessions: sessions,
	})
	msg.Data = data
	result, _ := json.Marshal(msg)
	return result
}

// NewSessionReattachedMessage creates a session reattached message
func NewSessionReattachedMessage(sessionID, workingDir, shell string) []byte {
	msg := BaseMessage{
		Type:      MessageTypeSessionReattached,
		SessionID: sessionID,
	}
	data, _ := json.Marshal(SessionReattachedMessage{
		SessionID:        sessionID,
		WorkingDirectory: workingDir,
		Shell:            shell,
	})
	msg.Data = data
	result, _ := json.Marshal(msg)
	return result
}

// NewScrollbackMessage creates a scrollback message with buffered output
func NewScrollbackMessage(sessionID, data string) []byte {
	msg := BaseMessage{
		Type:      MessageTypeScrollback,
		SessionID: sessionID,
	}
	scrollData, _ := json.Marshal(ScrollbackMessage{
		Data: data,
	})
	msg.Data = scrollData
	result, _ := json.Marshal(msg)
	return result
}
