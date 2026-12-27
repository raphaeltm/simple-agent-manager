package messagereport

import "errors"

var errNodeCallbacksPaused = errors.New("node callbacks paused pending management repair")

// A node identity rejection suspends delivery without changing the workspace's
// own terminal state or discarding its bounded outbox.
func (r *Reporter) PauseNodeCallbacks() {
	if r == nil {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.nodeCallbacksPaused.Store(true)
	select {
	case r.terminalWakeC <- struct{}{}:
	default:
	}
}

func (r *Reporter) ResumeNodeCallbacks() {
	if r == nil {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.nodeCallbacksPaused.Store(false)
}

func (r *Reporter) nodeDeliveryPaused() bool {
	if r == nil {
		return true
	}
	return r.nodeCallbacksPaused.Load()
}
