package acp

import (
	"strconv"
	"testing"

	acpsdk "github.com/coder/acp-go-sdk"
)

// Exercise the SDK callback through serialization, viewer queues and extraction.
// The SQLite reporter is measured separately so no network or disk waits enter here.
func BenchmarkSessionUpdate(b *testing.B) {
	for _, viewers := range []int{1, 4} {
		b.Run(strconv.Itoa(viewers)+"-viewers", func(b *testing.B) {
			benchmarkSessionBurst(b, viewers)
		})
	}
}

func benchmarkSessionBurst(b *testing.B, viewers int) {
	const burst = 100
	update := acpsdk.SessionNotification{
		SessionId: "chat",
		Update: acpsdk.SessionUpdate{
			AgentMessageChunk: &acpsdk.SessionUpdateAgentMessageChunk{
				Content: acpsdk.ContentBlock{Text: &acpsdk.ContentBlockText{Text: "next chunk"}},
			},
		},
	}
	reporter := &mockMessageReporter{}
	host := NewSessionHost(SessionHostConfig{GatewayConfig: GatewayConfig{MessageReporter: reporter}})
	b.Cleanup(host.cancel)
	for i := range viewers {
		host.viewers[strconv.Itoa(i)] = &Viewer{sendCh: make(chan []byte, burst)}
	}
	client := sessionHostClient{host: host}
	for b.Loop() {
		for range burst {
			if err := client.SessionUpdate(b.Context(), update); err != nil {
				b.Fatal(err)
			}
		}
		if len(reporter.messages) != burst || reporter.messages[0].Content != "next chunk" {
			b.Fatal("incomplete extraction")
		}
		reporter.messages = reporter.messages[:0]
		drainBenchmarkViewers(b, host, burst)
	}
}

func drainBenchmarkViewers(b *testing.B, host *SessionHost, burst int) {
	for _, viewer := range host.viewers {
		if len(viewer.sendCh) != burst {
			b.Fatal("dropped viewer updates")
		}
		for range burst {
			<-viewer.sendCh
		}
	}
}
