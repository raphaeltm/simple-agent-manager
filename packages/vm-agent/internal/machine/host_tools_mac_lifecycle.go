package machine

import (
	"context"
	"errors"
)

// macToolObserver belongs to stayRegistered, whose context is the service's lifetime. Only that
// loop changes its state. Revocation stops Apple reads without deleting the owner's SAM files.
type macToolObserver struct {
	watch  func(context.Context)
	cancel context.CancelFunc
	done   <-chan struct{}
}

func newMacToolObserver(host hostTools) macToolObserver {
	if host.mac == nil {
		return macToolObserver{}
	}
	return macToolObserver{watch: host.watchMacTools}
}

// renewed starts discovery only after SAM accepts this registration, including after a restart
// with a persisted removal marker. A network outage does not revoke an already accepted observer.
func (o *macToolObserver) renewed(service context.Context, err error) {
	if errors.Is(err, errRemoved) {
		o.stop()
		return
	}
	if err != nil || service.Err() != nil || o.watch == nil || o.cancel != nil {
		return
	}
	ctx, cancel := context.WithCancel(service)
	done := make(chan struct{})
	previous := o.done
	o.cancel, o.done = cancel, done
	go func() {
		defer close(done)
		if previous != nil {
			// Joining the retired generation happens here, never in token renewal. Even a quick
			// revoke/accept sequence cannot overlap a command still cleaning up its pipes.
			<-previous
		}
		if ctx.Err() == nil {
			o.watch(ctx)
		}
	}()
}

func (o *macToolObserver) stop() {
	if o.cancel != nil {
		o.cancel()
		o.cancel = nil
	}
}
