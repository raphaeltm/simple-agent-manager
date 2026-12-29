package server

import (
	"context"
	"errors"
	"fmt"
	"io"
	"time"

	"github.com/workspace/vm-agent/internal/config"
)

var errSnapshotHomeChanged = errors.New("required HOME changed during capture")

var snapshotHomeRetryTimer = time.NewTimer

// captureConsistentHome retries only consistency failures. Every failed attempt, including
// its committed groups and omission metadata, is discarded before re-inventorying. Neither
// optional HOME nor the WIP bundle is repeated here. Archive encoding and restore stay unchanged.
func (c *snapshotArtifactCapture) captureConsistentHome(ctx context.Context, source snapshotHomeSource, limits snapshotHomeLimits) (*snapshotHomeArchiver, error) {
	home, err := captureRequiredHomeOnce(ctx, source, limits, c.conversation)
	if !errors.Is(err, errSnapshotHomeChanged) || ctx.Err() != nil {
		return home, err
	}
	unstable := err
	timeout, interval := c.server.snapshotHomeRetryDurations()
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	for {
		timer := snapshotHomeRetryTimer(interval)
		select {
		case <-ctx.Done():
			timer.Stop()
			return nil, snapshotHomeRetryError(unstable, ctx.Err())
		case <-timer.C:
		}
		home, err = captureRequiredHomeOnce(ctx, source, limits, c.conversation)
		if ctx.Err() != nil {
			if home != nil {
				home.discard()
			}
			return nil, snapshotHomeRetryError(unstable, ctx.Err())
		}
		if !errors.Is(err, errSnapshotHomeChanged) {
			return home, err
		}
		unstable = err
	}
}

func captureRequiredHomeOnce(ctx context.Context, source snapshotHomeSource, limits snapshotHomeLimits, conversation snapshotConversation) (*snapshotHomeArchiver, error) {
	home, err := newSnapshotHomeArchiver(source, limits, conversation)
	if err != nil {
		return nil, err
	}
	err = home.captureRequired(ctx)
	if ctx.Err() != nil {
		err = ctx.Err()
	}
	if err != nil {
		home.discard()
		return nil, err
	}
	return home, nil
}

func snapshotHomeRetryError(unstable, err error) error {
	if unstable == nil {
		return err
	}
	return fmt.Errorf("required HOME did not stabilize: %w: %w", unstable, err)
}

func (s *Server) snapshotHomeRetryDurations() (timeout, interval time.Duration) {
	timeout, interval = config.DefaultSessionSnapshotHomeRetryTimeout, config.DefaultSessionSnapshotHomeRetryInterval
	if s.config != nil {
		if s.config.SessionSnapshotHomeRetryTimeout > 0 {
			timeout = s.config.SessionSnapshotHomeRetryTimeout
		}
		if s.config.SessionSnapshotHomeRetryInterval > 0 {
			interval = s.config.SessionSnapshotHomeRetryInterval
		}
	}
	return
}

// snapshotRecordReader checks a JSONL record boundary in constant memory, including lines
// larger than Scanner's limit. The harness writes JSONL with a newline after every record.
type snapshotRecordReader struct {
	io.Reader
	read int64
	last byte
}

func (r *snapshotRecordReader) Read(p []byte) (int, error) {
	n, err := r.Reader.Read(p)
	if n > 0 {
		r.read += int64(n)
		r.last = p[n-1]
	}
	return n, err
}
