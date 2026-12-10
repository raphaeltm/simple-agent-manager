package server

import (
	"context"
	"log/slog"
	"sync"
	"time"

	"github.com/workspace/vm-agent/internal/config"
)

type snapshotProgressReporter struct {
	server        *Server
	workspaceID   string
	chatSessionID string
	generation    string
	token         string
	minInterval   time.Duration
	mu            sync.Mutex
	lastReported  time.Time
}

func newSnapshotProgressReporter(server *Server, workspaceID, chatSessionID, generation, token string) *snapshotProgressReporter {
	return &snapshotProgressReporter{
		server:        server,
		workspaceID:   workspaceID,
		chatSessionID: chatSessionID,
		generation:    generation,
		token:         token,
		minInterval:   server.sessionSnapshotProgressReportInterval(),
	}
}

func (s *Server) sessionSnapshotProgressReportInterval() time.Duration {
	if s != nil && s.config != nil && s.config.SessionSnapshotProgressReportInterval > 0 {
		return s.config.SessionSnapshotProgressReportInterval
	}
	return config.DefaultSessionSnapshotProgressReportInterval
}

func (s *Server) sessionSnapshotProgressReportTimeout() time.Duration {
	if s != nil && s.config != nil && s.config.SessionSnapshotProgressReportTimeout > 0 {
		return s.config.SessionSnapshotProgressReportTimeout
	}
	return config.DefaultSessionSnapshotProgressReportTimeout
}

func (r *snapshotProgressReporter) Report(ctx context.Context, step string) {
	if r == nil || r.server == nil || r.generation == "" || r.token == "" {
		return
	}
	if ctx.Err() != nil {
		return
	}
	now := time.Now()
	r.mu.Lock()
	if !r.lastReported.IsZero() && now.Sub(r.lastReported) < r.minInterval {
		r.mu.Unlock()
		return
	}
	r.lastReported = now
	r.mu.Unlock()

	reportCtx, cancel := context.WithTimeout(ctx, r.server.sessionSnapshotProgressReportTimeout())
	defer cancel()
	if err := r.server.reportSnapshotProgress(reportCtx, r.workspaceID, r.chatSessionID, r.generation, step, r.token); err != nil {
		if ctx.Err() != nil {
			// The caller stopped reporting (a finished upload's heartbeat); not a failure.
			return
		}
		slog.Warn("Session snapshot progress report failed", "chatSessionId", r.chatSessionID, "workspaceId", r.workspaceID, "step", step, "error", err)
	}
}

// heartbeat reports step until the returned stop function is called. It ticks at half the
// progress interval so Report's own throttle (one callback per interval, stamped when it runs)
// never skips a whole period. stop cancels any in-flight report and waits for the goroutine to
// exit, so stop is prompt and no report is sent after it returns.
func (r *snapshotProgressReporter) heartbeat(ctx context.Context, step string) (stop func()) {
	if r == nil || r.server == nil {
		return func() {
			// No reporter: nothing was started, so there is nothing to stop.
		}
	}
	interval := r.minInterval
	if interval <= 0 {
		interval = config.DefaultSessionSnapshotProgressReportInterval
	}
	heartbeatCtx, cancel := context.WithCancel(ctx)
	exited := make(chan struct{})
	go func() {
		defer close(exited)
		ticker := time.NewTicker(max(interval/2, time.Millisecond))
		defer ticker.Stop()
		for {
			select {
			case <-heartbeatCtx.Done():
				return
			case <-ticker.C:
				r.Report(heartbeatCtx, step)
			}
		}
	}()
	var once sync.Once
	return func() {
		once.Do(func() {
			cancel()
			<-exited
		})
	}
}
