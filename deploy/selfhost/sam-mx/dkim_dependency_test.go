package main

import (
	"bytes"
	"testing"

	"github.com/emersion/go-msgauth/dkim"
)

// Exercise the real SMTP DATA path: a library verification result must survive
// SAM's alignment/replay checks and reach the authenticated HTTP gateway.
func TestDKIMIdentifierDomainComparison(t *testing.T) {
	for _, tc := range []struct {
		name       string
		identifier string
		accepted   bool
	}{
		{"same domain", "alice@sender.example", true},
		{"case insensitive domain", "alice@SeNdEr.ExAmPlE", true},
		{"unrelated domain", "alice@evil.example", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			checkDKIMIdentifierDelivery(t, tc.identifier, tc.accepted)
		})
	}
}

func checkDKIMIdentifierDelivery(t *testing.T, identifier string, accepted bool) {
	t.Helper()
	h := newHarness(t, nil)
	var signed bytes.Buffer
	err := dkim.Sign(&signed, bytes.NewReader(message(allowedFrom, "identifier")), &dkim.SignOptions{
		Domain: "sender.example", Identifier: identifier,
		Selector: "sel", Signer: h.key,
		HeaderKeys: []string{"From", "To", "Subject", "Message-ID", "Date"},
	})
	if err != nil {
		t.Fatal(err)
	}
	err = h.send("bounce@other.example", []string{agentRcpt}, signed.Bytes())
	if !accepted {
		if code := smtpCode(t, err); code != 550 {
			t.Fatalf("SMTP code = %d, want 550", code)
		}
		if h.gateway.count() != 0 {
			t.Fatal("an unrelated identifier domain reached the gateway")
		}
		return
	}
	if err != nil {
		t.Fatalf("signed SMTP delivery failed: %v", err)
	}
	if h.gateway.count() != 1 {
		t.Fatalf("gateway calls = %d, want 1", h.gateway.count())
	}
	call := h.gateway.calls[0]
	if call.header.Get(headerMailAuth) != "pass" || call.header.Get(headerMailAuthFrom) != allowedFrom || call.header.Get(headerRcptTo) != agentRcpt {
		t.Fatal("gateway did not receive the authenticated sender and recipient")
	}
	if !bytes.Equal(call.body, signed.Bytes()) {
		t.Fatal("gateway did not receive the original signed message")
	}
}
