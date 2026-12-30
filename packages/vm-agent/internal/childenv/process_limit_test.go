package childenv

import (
	"strings"
	"testing"
)

func TestResolveChatProcessLimit(t *testing.T) {
	for _, tc := range []struct {
		name, raw string
		ceiling   uint64
		want      uint64
		note      string // a part of the note; empty: no note
	}{
		{"missing", "", 2666, DefaultChatProcessLimit, ""},
		{"blank", "   ", 2666, DefaultChatProcessLimit, ""},
		{"lower", "300", 2666, 300, ""},
		{"higher", "2000", 2666, 2000, ""},
		{"at the ceiling", "2666", 2666, 2666, ""},
		{"spaces around", " 512 ", 2666, 512, ""},
		{"zero", "0", 2666, DefaultChatProcessLimit, "not a whole number above zero"},
		{"negative", "-5", 2666, DefaultChatProcessLimit, "not a whole number above zero"},
		{"words", "unlimited", 2666, DefaultChatProcessLimit, "not a whole number above zero"},
		{"fraction", "1.5", 2666, DefaultChatProcessLimit, "not a whole number above zero"},
		{"above the ceiling", "99999999", 2666, 2666, "above the 2666 processes"},
		{"default above a low ceiling", "", 500, 500, "1024 is above the 500 processes"},
		{"bad and above a low ceiling", "x", 500, 500, "the setting holds \"x\", not a whole number above zero; using the default 1024; 1024 is above the 500"},
		{"ceiling unknown", "99999999", 0, 99999999, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, note := ResolveChatProcessLimit("the setting", tc.raw, tc.ceiling)
			if got != tc.want {
				t.Errorf("limit %d, want %d", got, tc.want)
			}
			if tc.note == "" && note != "" || tc.note != "" && !strings.Contains(note, tc.note) {
				t.Errorf("note %q, want one with %q", note, tc.note)
			}
		})
	}
}
