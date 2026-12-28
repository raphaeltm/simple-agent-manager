package resourcehistory

import (
	"context"
	"time"
)

// NetworkRelay binds one adapter's reports to the chat that launched it. The
// workspace collector may be shared by multiple chats, even concurrently.
type NetworkRelay struct {
	collector *Collector
	sessionID string
	stopping  chan struct{}
	done      chan struct{}
}

// BeginNetworkRelay registers the reader before the helper starts. Closing
// admission and snapshotting outstanding readers share the collector lock.
func (c *Collector) BeginNetworkRelay(sessionID string) *NetworkRelay {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return nil
	}
	if c.auditDrains == nil {
		c.auditDrains = make(map[*NetworkRelay]struct{})
	}
	r := &NetworkRelay{collector: c, sessionID: sessionID, stopping: make(chan struct{}), done: make(chan struct{})}
	c.auditDrains[r] = struct{}{}
	return r
}

func (r *NetworkRelay) RecordNetworkReport(report NetworkReport) {
	c := r.collector
	c.mu.Lock()
	defer c.mu.Unlock()
	if _, active := c.auditDrains[r]; active {
		c.recordNetworkReportLocked(r.sessionID, report)
	}
}

func (r *NetworkRelay) Stopping() <-chan struct{} { return r.stopping }

// Done releases the registration after stdout has been drained.
func (r *NetworkRelay) Done() {
	r.collector.mu.Lock()
	defer r.collector.mu.Unlock()
	delete(r.collector.auditDrains, r)
	close(r.done)
}

func (c *Collector) drainNetworkRelays(ctx context.Context) {
	c.mu.Lock()
	wait := make([]chan struct{}, 0, len(c.auditDrains))
	for r := range c.auditDrains {
		close(r.stopping)
		wait = append(wait, r.done)
	}
	c.mu.Unlock()
	if len(wait) == 0 {
		return
	}
	// All helpers drain concurrently. Reserve half the shutdown budget for upload.
	budget := c.cfg.UploadTimeout
	if deadline, ok := ctx.Deadline(); ok {
		budget = min(budget, time.Until(deadline))
	}
	drainCtx, cancel := context.WithTimeout(ctx, budget/2)
	defer cancel()
	for _, done := range wait {
		select {
		case <-done:
		case <-drainCtx.Done():
			c.mu.Lock()
			if len(c.auditDrains) > 0 {
				c.recordNetworkReportLocked("", NetworkReport{Incomplete: true})
				clear(c.auditDrains)
			}
			c.mu.Unlock()
			return
		}
	}
}
