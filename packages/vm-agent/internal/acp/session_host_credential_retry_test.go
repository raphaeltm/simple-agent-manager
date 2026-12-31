package acp

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"testing/iotest"
	"time"

	"github.com/workspace/vm-agent/internal/callbackretry"
)

func TestCredentialFetchSurvivesSeveralSecondsOfControlPlaneFailure(t *testing.T) {
	started := time.Now()
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if time.Since(started) < 4*time.Second {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		fmt.Fprint(w, `{"apiKey":"test-key"}`)
	}))
	defer server.Close()
	host := NewSessionHost(SessionHostConfig{GatewayConfig: GatewayConfig{
		ControlPlaneURL: server.URL, WorkspaceID: "workspace", HTTPClient: server.Client(),
	}})
	defer host.Stop()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	credential, err := host.fetchAgentKey(ctx, "openai-codex")
	if err != nil || credential == nil || credential.credential != "test-key" {
		t.Fatalf("credential fetch did not recover: credential=%v err=%v", credential != nil, err)
	}
	if calls.Load() < 2 || time.Since(started) < 4*time.Second {
		t.Fatal("test did not cross the outage")
	}
}

func TestCredentialFetchRetriesTimeoutDisconnectAndEmptyResponse(t *testing.T) {
	for _, kind := range []string{"timeout", "disconnect", "empty", "truncated", "500", "502", "504"} {
		t.Run(kind, func(t *testing.T) {
			var calls atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if calls.Add(1) > 2 {
					fmt.Fprint(w, `{"apiKey":"test-key"}`)
					return
				}
				switch kind {
				case "timeout":
					select {
					case <-r.Context().Done():
					case <-time.After(250 * time.Millisecond):
					}
				case "disconnect":
					conn, _, _ := w.(http.Hijacker).Hijack()
					conn.Close()
				case "empty":
					return
				case "truncated":
					fmt.Fprint(w, `{"apiKey":"unfinished`)
				default:
					var status int
					fmt.Sscan(kind, &status)
					w.WriteHeader(status)
				}
			}))
			defer server.Close()
			host := NewSessionHost(SessionHostConfig{GatewayConfig: GatewayConfig{
				ControlPlaneURL: server.URL, WorkspaceID: "workspace", HTTPClient: server.Client(),
				AgentCredentialRetry:          callbackretry.Config{InitialDelay: time.Millisecond, MaxDelay: time.Millisecond, MaxElapsed: time.Second, MaxAttempts: 4},
				AgentCredentialRequestTimeout: 10 * time.Millisecond,
			}})
			defer host.Stop()
			if _, err := host.fetchAgentKey(context.Background(), "openai-codex"); err != nil || calls.Load() != 3 {
				t.Fatalf("temporary %s failed: calls=%d err=%v", kind, calls.Load(), err)
			}
		})
	}
}

func TestCredentialFetchDeadlineRetainsTemporaryClassification(t *testing.T) {
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		select {
		case <-r.Context().Done():
		case <-time.After(time.Second):
		}
	}))
	defer server.Close()
	host := NewSessionHost(SessionHostConfig{GatewayConfig: GatewayConfig{
		ControlPlaneURL: server.URL, WorkspaceID: "workspace", HTTPClient: server.Client(),
		AgentCredentialRetry:          callbackretry.Config{InitialDelay: time.Millisecond, MaxDelay: time.Millisecond, MaxElapsed: 80 * time.Millisecond, MaxAttempts: 100},
		AgentCredentialRequestTimeout: time.Second,
	}})
	defer host.Stop()
	started := time.Now()
	_, err := host.fetchAgentKey(context.Background(), "openai-codex")
	if !errors.Is(err, ErrAgentCredentialUnavailable) || calls.Load() != 1 || time.Since(started) > 500*time.Millisecond {
		t.Fatalf("deadline lost retry bound/classification: calls=%d elapsed=%v err=%v", calls.Load(), time.Since(started), err)
	}
}

func TestFirstAgentStartRetriesCredentialAndCreatesOneSession(t *testing.T) {
	installFakeAgentBinary(t, "claude-agent-acp")
	server := newAgentKeyServer(t, 2)
	peer := newFakeACPServer(true, false)
	host := newRestoreTestHost(t, server.URL, peer, nil)
	host.config.PreviousAcpSessionID, host.config.PreviousAgentType = "", ""
	host.config.AgentCredentialRetry = callbackretry.Config{InitialDelay: time.Millisecond, MaxDelay: time.Millisecond, MaxElapsed: time.Second, MaxAttempts: 3}
	defer host.Stop()
	if _, err := host.SelectAgent(context.Background(), "claude-code"); err != nil || host.Status() != HostReady {
		t.Fatalf("first start did not recover: status=%s err=%v", host.Status(), err)
	}
	if peer.newSessionCalls.Load() != 1 || peer.loadSessionCalls.Load() != 0 {
		t.Fatalf("first start used wrong session path: new=%d load=%d", peer.newSessionCalls.Load(), peer.loadSessionCalls.Load())
	}
}

func TestCredentialFetchPermanentResponsesAreNotRetried(t *testing.T) {
	for _, status := range []int{401, 403, 404, 410, 200} {
		t.Run(fmt.Sprint(status), func(t *testing.T) {
			var calls atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				w.WriteHeader(status)
				fmt.Fprint(w, `{}`)
			}))
			defer server.Close()
			host := NewSessionHost(SessionHostConfig{GatewayConfig: GatewayConfig{
				ControlPlaneURL: server.URL, WorkspaceID: "workspace", HTTPClient: server.Client(),
			}})
			defer host.Stop()
			ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
			defer cancel()
			if _, err := host.fetchAgentKey(ctx, "openai-codex"); err == nil {
				t.Fatal("permanent response succeeded")
			}
			if calls.Load() != 1 || ctx.Err() != nil {
				t.Fatalf("permanent response retried or waited for deadline: calls=%d ctx=%v", calls.Load(), ctx.Err())
			}
		})
	}
}

func TestCredentialFetchRetriesResponseBodyReadErrors(t *testing.T) {
	for _, readErr := range []error{syscall.ECONNRESET, io.ErrClosedPipe} {
		t.Run(readErr.Error(), func(t *testing.T) {
			var calls atomic.Int32
			client := &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				body := io.NopCloser(strings.NewReader(`{"apiKey":"test-key"}`))
				if calls.Add(1) <= 2 {
					body = io.NopCloser(iotest.ErrReader(readErr))
				}
				return &http.Response{StatusCode: http.StatusOK, Header: make(http.Header), Body: body, Request: r}, nil
			})}
			host := NewSessionHost(SessionHostConfig{GatewayConfig: GatewayConfig{
				ControlPlaneURL: "https://control.test", WorkspaceID: "workspace", HTTPClient: client,
				AgentCredentialRetry: callbackretry.Config{InitialDelay: time.Millisecond, MaxDelay: time.Millisecond, MaxElapsed: time.Second, MaxAttempts: 4},
			}})
			defer host.Stop()
			credential, err := host.fetchAgentKey(context.Background(), "openai-codex")
			if err != nil || credential == nil || credential.credential != "test-key" || calls.Load() != 3 {
				t.Fatalf("body read error did not retry: calls=%d credential=%v err=%v", calls.Load(), credential != nil, err)
			}
		})
	}
}

func TestCredentialFetchMalformedJSONIsPermanent(t *testing.T) {
	for _, body := range []string{`not json`, `{"apiKey":123}`} {
		t.Run(body, func(t *testing.T) {
			var calls atomic.Int32
			client := &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				calls.Add(1)
				return &http.Response{StatusCode: http.StatusOK, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(body)), Request: r}, nil
			})}
			host := NewSessionHost(SessionHostConfig{GatewayConfig: GatewayConfig{
				ControlPlaneURL: "https://control.test", WorkspaceID: "workspace", HTTPClient: client,
				AgentCredentialRetry: callbackretry.Config{InitialDelay: time.Millisecond, MaxDelay: time.Millisecond, MaxElapsed: time.Second, MaxAttempts: 4},
			}})
			defer host.Stop()
			_, err := host.fetchAgentKey(context.Background(), "openai-codex")
			if err == nil || errors.Is(err, ErrAgentCredentialUnavailable) || calls.Load() != 1 {
				t.Fatalf("malformed JSON was retried: calls=%d err=%v", calls.Load(), err)
			}
		})
	}
}
