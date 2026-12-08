package server

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"github.com/workspace/vm-agent/internal/bootlog"
	"github.com/workspace/vm-agent/internal/bootstrap"
	"github.com/workspace/vm-agent/internal/config"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestProvisioningRuntimeAssetsRetries(t *testing.T) {
	for _, tc := range []struct {
		name                                     string
		status, failures, wantCalls, wantPrepare int
	}{
		{"transient", 500, 1, 2, 1}, {"persistent", 503, 9, 3, 0}, {"unauthorized", 401, 9, 1, 0}, {"forbidden", 403, 9, 1, 0},
		{"configured_outer_limit", 503, 9, 10, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var calls atomic.Int32
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch {
				case strings.HasSuffix(r.URL.Path, "/git-token"):
					fmt.Fprint(w, `{"token":"test-git"}`)
				case strings.HasSuffix(r.URL.Path, "/runtime-assets"):
					if r.Header.Get("Authorization") != "Bearer test-callback" {
						t.Error("callback identity changed")
					}
					if int(calls.Add(1)) <= tc.failures {
						w.WriteHeader(tc.status)
						fmt.Fprint(w, "private-body-secret")
						return
					}
					fmt.Fprint(w, `{"workspaceId":"ws-assets","envVars":[{"key":"TEST","value":"asset-secret","isSecret":true}],"files":[]}`)
				default:
					w.WriteHeader(http.StatusNoContent)
				}
			}))
			defer upstream.Close()
			prepared := 0
			original := prepareWorkspaceForRuntime
			defer func() { prepareWorkspaceForRuntime = original }()
			prepareWorkspaceForRuntime = func(ctx context.Context, _ *config.Config, state bootstrap.ProvisionState, _ *bootlog.Reporter) (bool, error) {
				prepared++
				if len(state.ProjectEnvVars) != 1 || state.ProjectEnvVars[0].Value != "asset-secret" {
					t.Error("assets not delivered")
				}
				return false, ctx.Err()
			}
			maxAttempts := 3
			if tc.wantCalls > 3 {
				maxAttempts = tc.wantCalls
			}
			s := &Server{config: &config.Config{ControlPlaneURL: upstream.URL, WorkspaceDir: t.TempDir(), CallbackToken: "test-callback", RuntimeAssetsRetry: config.RuntimeAssetsRetryConfig{MaxAttempts: maxAttempts, RetryDelay: time.Millisecond}}}
			_, err := s.provisionWorkspaceRuntime(t.Context(), &WorkspaceRuntime{ID: "ws-assets", WorkspaceDir: t.TempDir(), CallbackToken: "test-callback"})
			if int(calls.Load()) != tc.wantCalls || prepared != tc.wantPrepare {
				t.Fatalf("calls=%d prepare=%d err=%v", calls.Load(), prepared, err)
			}
			if tc.wantPrepare == 1 {
				if err != nil {
					t.Fatal(err)
				}
			} else {
				if err == nil || !strings.Contains(err.Error(), fmt.Sprintf("attempts=%d", tc.wantCalls)) {
					t.Fatalf("missing failure attempts: %v", err)
				}
				for _, secret := range []string{"private-body-secret", "test-callback", "asset-secret"} {
					if strings.Contains(err.Error(), secret) {
						t.Fatal("secret in error")
					}
				}
			}
		})
	}
}

func TestRuntimeAssetsCancellationAndBudgets(t *testing.T) {
	for _, mode := range []string{"cancel_before", "cancel_request", "cancel_backoff", "read_budget", "provision_budget"} {
		t.Run(mode, func(t *testing.T) {
			var calls atomic.Int32
			attempted := make(chan struct{}, 1)
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch {
				case strings.HasSuffix(r.URL.Path, "/git-token"):
					fmt.Fprint(w, `{"token":"test-git"}`)
				case strings.HasSuffix(r.URL.Path, "/runtime-assets"):
					calls.Add(1)
					attempted <- struct{}{}
					if mode == "cancel_request" {
						<-r.Context().Done()
						return
					}
					w.WriteHeader(503)
				default:
					w.WriteHeader(http.StatusNoContent)
				}
			}))
			defer upstream.Close()
			cfg := config.RuntimeAssetsRetryConfig{Timeout: time.Second, AttemptTimeout: time.Second, MaxAttempts: 100, RetryDelay: time.Hour}
			s := &Server{config: &config.Config{ControlPlaneURL: upstream.URL, WorkspaceDir: t.TempDir(), CallbackToken: "test-callback", RuntimeAssetsRetry: cfg}}
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			want := context.Canceled
			if mode == "cancel_before" {
				cancel()
			}
			if mode == "read_budget" {
				s.config.RuntimeAssetsRetry.Timeout = 40 * time.Millisecond
				want = context.DeadlineExceeded
			}
			if mode == "provision_budget" {
				s.config.BootstrapTimeout = 40 * time.Millisecond
				want = context.DeadlineExceeded
			}
			original := prepareWorkspaceForRuntime
			defer func() { prepareWorkspaceForRuntime = original }()
			prepareWorkspaceForRuntime = func(context.Context, *config.Config, bootstrap.ProvisionState, *bootlog.Reporter) (bool, error) {
				t.Error("bootstrap ran after cancellation")
				return false, nil
			}
			done := make(chan error, 1)
			start := time.Now()
			go func() {
				var err error
				if mode == "provision_budget" {
					_, err = s.provisionWorkspaceRuntime(ctx, &WorkspaceRuntime{ID: "ws-assets", WorkspaceDir: t.TempDir(), CallbackToken: "test-callback"})
				} else {
					_, err = s.fetchProjectRuntimeAssetsForWorkspace(ctx, "ws-assets", "test-callback", "")
				}
				done <- err
			}()
			if mode == "cancel_request" || mode == "cancel_backoff" {
				select {
				case <-attempted:
					cancel()
				case <-time.After(time.Second):
					t.Fatal("request never ran")
				}
			}
			select {
			case err := <-done:
				if !errors.Is(err, want) {
					t.Fatalf("want %v got %v", want, err)
				}
				wantCalls := int32(1)
				if mode == "cancel_before" {
					wantCalls = 0
				}
				if calls.Load() != wantCalls {
					t.Fatalf("calls=%d want %d", calls.Load(), wantCalls)
				}
				if time.Since(start) > time.Second {
					t.Fatal("deadline ignored")
				}
			case <-time.After(2 * time.Second):
				t.Fatal("cancellation ignored")
			}
		})
	}
}

func TestRuntimeAssetsAttemptTimeoutRecovery(t *testing.T) {
	var calls atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if calls.Add(1) == 1 {
			<-r.Context().Done()
			return
		}
		fmt.Fprint(w, `{"workspaceId":"ws-assets","envVars":[],"files":[]}`)
	}))
	defer upstream.Close()
	s := &Server{config: &config.Config{ControlPlaneURL: upstream.URL, RuntimeAssetsRetry: config.RuntimeAssetsRetryConfig{Timeout: time.Second, AttemptTimeout: 20 * time.Millisecond, RetryDelay: time.Millisecond}}}
	_, err := s.fetchProjectRuntimeAssetsForWorkspace(t.Context(), "ws-assets", "test-callback", "")
	if err != nil || calls.Load() != 2 {
		t.Fatalf("calls=%d err=%v", calls.Load(), err)
	}
}

func TestRuntimeAssetsRedirectInvalidResponseAndRedaction(t *testing.T) {
	for _, status := range []int{200, 307, 401, 403, 503} {
		t.Run(fmt.Sprint(status), func(t *testing.T) {
			var logs bytes.Buffer
			original := slog.Default()
			slog.SetDefault(slog.New(slog.NewTextHandler(&logs, nil)))
			defer slog.SetDefault(original)
			var calls, destinationCalls atomic.Int32
			destination := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { destinationCalls.Add(1) }))
			defer destination.Close()
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				w.Header().Set("Location", destination.URL+"/secret-url")
				w.WriteHeader(status)
				fmt.Fprint(w, "private-body-secret")
			}))
			defer upstream.Close()
			s := &Server{config: &config.Config{ControlPlaneURL: upstream.URL, RuntimeAssetsRetry: config.RuntimeAssetsRetryConfig{RetryDelay: time.Millisecond}}}
			_, err := s.fetchProjectRuntimeAssetsForWorkspace(t.Context(), "ws-assets", "private-token-secret", "")
			want := int32(1)
			if status == 503 {
				want = 3
			}
			if err == nil || calls.Load() != want || destinationCalls.Load() != 0 {
				t.Fatalf("calls=%d destination=%d err=%v", calls.Load(), destinationCalls.Load(), err)
			}
			for _, secret := range []string{"private-body-secret", "private-token-secret", "secret-url"} {
				if strings.Contains(logs.String()+err.Error(), secret) {
					t.Fatalf("secret leaked: %s", secret)
				}
			}
			var failure *runtimeAssetsFetchError
			if !errors.As(err, &failure) || failure.attempts != int(want) {
				t.Fatalf("missing classification/count: %v", err)
			}
			if status == 503 && failure.category != "upstream_unavailable" {
				t.Fatal("missing transient classification")
			}
		})
	}
}
