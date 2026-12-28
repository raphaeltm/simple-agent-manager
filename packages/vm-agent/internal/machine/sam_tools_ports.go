package machine

// Ports root holds for a slot's SAM tools listeners where the slot shares the machine's network (an
// own Mac, accounts_sam_tools.go). The packet filter decides who may connect to a port, not who may
// bind it: a chat could otherwise bind a port of another chat's block first, and that chat would go
// without SAM tools. So root binds the whole block before the chat's user runs anything and keeps it
// bound until the slot is gone. A listener borrows its port from the hold and gives it back when it
// closes; the port is never unbound in between. A connection to a port no listener has is closed at
// once.

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"slices"
	"sync"
	"syscall"
	"time"

	"github.com/workspace/vm-agent/internal/samtools"
)

// heldPort is one port of a block, bound by root.
type heldPort struct {
	listener net.Listener
	mu       sync.Mutex
	lent     *lentListener
}

func holdPort(port int) (*heldPort, error) {
	listener, err := net.Listen("tcp", loopbackPort(port))
	if err != nil {
		return nil, err
	}
	h := &heldPort{listener: listener}
	go h.serve()
	return h, nil
}

func loopbackPort(port int) string { return fmt.Sprintf("127.0.0.1:%d", port) }

// serve hands each connection to the listener that has borrowed the port, or closes it. An error
// other than the port being released (out of file descriptors, say) is waited out, as net/http does.
func (h *heldPort) serve() {
	var wait time.Duration
	for {
		conn, err := h.listener.Accept()
		if errors.Is(err, net.ErrClosed) {
			return
		}
		if err != nil {
			wait = min(max(2*wait, 5*time.Millisecond), time.Second)
			slog.Warn("machine: a held SAM tools port could not accept; trying again", "address", h.listener.Addr(), "error", err, "wait", wait)
			time.Sleep(wait)
			continue
		}
		wait = 0
		h.mu.Lock()
		lent := h.lent
		h.mu.Unlock()
		if lent == nil || !lent.deliver(conn) {
			_ = conn.Close()
		}
	}
}

var errPortLent = errors.New("the port already has a listener")

// lend gives the port to one listener at a time.
func (h *heldPort) lend() (*lentListener, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.lent != nil {
		return nil, errPortLent
	}
	h.lent = &lentListener{held: h, conns: make(chan net.Conn), done: make(chan struct{})}
	return h.lent, nil
}

func (h *heldPort) lentNow() bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.lent != nil
}

func (h *heldPort) release() {
	_ = h.listener.Close()
	h.mu.Lock()
	lent := h.lent
	h.mu.Unlock()
	if lent != nil {
		_ = lent.Close()
	}
}

// lentListener is a held port as one listener sees it. Closing it gives the port back.
type lentListener struct {
	held  *heldPort
	conns chan net.Conn
	done  chan struct{}
	once  sync.Once
}

func (l *lentListener) deliver(conn net.Conn) bool {
	select {
	case l.conns <- conn:
		return true
	case <-l.done:
		return false
	}
}

func (l *lentListener) Accept() (net.Conn, error) {
	select {
	case conn := <-l.conns:
		return conn, nil
	case <-l.done:
		return nil, net.ErrClosed
	}
}

func (l *lentListener) Close() error {
	l.once.Do(func() {
		close(l.done)
		l.held.mu.Lock()
		if l.held.lent == l {
			l.held.lent = nil
		}
		l.held.mu.Unlock()
	})
	return nil
}

func (l *lentListener) Addr() net.Addr { return l.held.listener.Addr() }

// portBlock is a slot's held ports. A port another program had bound when the block was taken is
// missing; taking the block again tries it again.
type portBlock struct {
	ports []int
	held  map[int]*heldPort
}

// hold binds every port of the block that it does not hold yet. It returns the ones that someone else
// has bound, and why it could not bind others (out of file descriptors, say).
func (b *portBlock) hold() (taken []int, failed error) {
	var errs []error
	for _, port := range b.ports {
		if b.held[port] != nil {
			continue
		}
		h, err := holdPort(port)
		switch {
		case errors.Is(err, syscall.EADDRINUSE):
			taken = append(taken, port)
		case err != nil:
			errs = append(errs, err)
		default:
			b.held[port] = h
		}
	}
	return taken, errors.Join(errs...)
}

func (b *portBlock) release() {
	for _, h := range b.held {
		h.release()
	}
	b.held = map[int]*heldPort{}
}

// holdSamToolsPorts binds the slot's block if its launcher has one. It runs before the slot's user
// runs anything, and again on every check, so a port someone else had is taken as soon as it is free.
// A port it cannot get is recorded; a listener that needs it cannot open.
func (m *slotManager) holdSamToolsPorts(workspaceID string) error {
	ports, err := m.launcher.SamToolsPorts(workspaceID)
	if err != nil || ports == nil {
		return err
	}
	l := m.samTools
	l.mu.Lock()
	block := l.blocks[workspaceID]
	if block == nil {
		// A workspace that wakes takes over its sleeping predecessor's files, and with them its
		// account and block, which root has held all along.
		for other, held := range l.blocks {
			if slices.Equal(held.ports, ports) {
				l.closeLocked(other)
				delete(l.blocks, other)
				block = held
				break
			}
		}
	}
	if block == nil {
		block = &portBlock{ports: ports, held: map[int]*heldPort{}}
	}
	l.blocks[workspaceID] = block
	taken, failed := block.hold()
	l.mu.Unlock()
	if failed != nil {
		m.reportSamTools(workspaceID, "sam_tools_ports_unheld", "SAM could not hold SAM tools ports of this workspace, and its chats on them have no SAM tools until it can (tried again at every check): "+failed.Error())
	} else {
		m.resolveSamTools(workspaceID, "sam_tools_ports_unheld", "SAM holds this workspace's SAM tools ports again")
	}
	if len(taken) > 0 {
		// Recorded now and tried again at the next check (sam_tools_holder.go). Holding the ports
		// across a restart of this service is idea 01MAYK04VCJV6MBHG9RT19ZDG7.
		go m.reportTakenSamToolsPorts(context.Background(), workspaceID, taken) // lsof is slow: hold the rest first
	} else {
		m.resolveTakenSamToolsPorts(workspaceID)
	}
	return nil
}

// releaseSamToolsPorts unbinds the slot's block once the slot is gone: its user may be the next chat's.
// The listeners close first.
func (m *slotManager) releaseSamToolsPorts(workspaceID string) {
	l := m.samTools
	l.mu.Lock()
	defer l.mu.Unlock()
	l.closeLocked(workspaceID)
	if block := l.blocks[workspaceID]; block != nil {
		block.release()
	}
	delete(l.blocks, workspaceID)
}

// handOverSamToolsPorts gives the block back to the sleeping chat whose files, account and ports the
// ending chat had taken over, so they stay held while it sleeps. The ending chat's listeners close.
func (m *slotManager) handOverSamToolsPorts(from, to string) {
	l := m.samTools
	l.mu.Lock()
	defer l.mu.Unlock()
	l.closeLocked(from)
	if block := l.blocks[from]; block != nil && l.blocks[to] == nil {
		l.blocks[to] = block
		delete(l.blocks, from)
	}
}

// borrowedConfig is the shared proxy configuration with its listener taken from the held port. The
// caller holds l.mu.
func (l *samToolsListeners) borrowedConfig(workspaceID string, port int) (cfgListen func(string, int) (net.Listener, error), giveBack func(), err error) {
	block := l.blocks[workspaceID]
	if block == nil {
		return nil, nil, errors.New("the workspace's SAM tools ports are not held")
	}
	if block.held[port] == nil {
		taken, failed := block.hold()
		switch {
		case block.held[port] != nil:
		case failed != nil && !slices.Contains(taken, port):
			return nil, nil, fmt.Errorf("SAM tools port %d could not be held: %w", port, failed)
		default:
			return nil, nil, fmt.Errorf("SAM tools port %d is held by another program (%d of the block are)", port, len(taken))
		}
	}
	lent, err := block.held[port].lend()
	if err != nil {
		return nil, nil, err
	}
	return func(string, int) (net.Listener, error) { return lent, nil }, func() { _ = lent.Close() }, nil
}

// openAt opens a listener at port, borrowing the port from the slot's block when it has one. The
// caller holds l.mu.
func (l *samToolsListeners) openAt(workspaceID string, ns samtools.ContainerNamespace, port int, upstream samtools.Upstream) (*samtools.Proxy, error) {
	if l.blocks[workspaceID] == nil {
		return l.open(l.config, ns, port, upstream)
	}
	listen, giveBack, err := l.borrowedConfig(workspaceID, port)
	if err != nil {
		return nil, err
	}
	cfg := l.config
	cfg.Listen = listen
	proxy, err := l.open(cfg, ns, port, upstream)
	if err != nil {
		giveBack()
	}
	return proxy, err
}

// openAmong opens the chat's listener at its recorded port, or at the first port of allowed that no
// other chat of the slot has. The caller holds l.mu and has made the slot's entry in l.slots.
func (l *samToolsListeners) openAmong(workspaceID, sessionID string, ns samtools.ContainerNamespace, port int, taken map[int]bool, allowed []int, upstream samtools.Upstream) (*samtools.Proxy, error) {
	candidates := allowed
	if slices.Contains(allowed, port) {
		candidates = append([]int{port}, allowed...)
	}
	var failed []error
	for _, candidate := range candidates {
		if taken[candidate] {
			continue
		}
		if block := l.blocks[workspaceID]; block != nil && block.held[candidate] != nil && block.held[candidate].lentNow() {
			continue
		}
		proxy, err := l.openAt(workspaceID, ns, candidate, upstream)
		if err != nil {
			failed = append(failed, err)
			continue
		}
		l.slots[workspaceID].proxies[sessionID] = proxy
		return proxy, nil
	}
	full := fmt.Errorf("none of the workspace's %d SAM tools ports is free (%d are recorded for its other chats)", len(allowed), len(taken))
	if len(failed) == 0 {
		return nil, full
	}
	return nil, fmt.Errorf("%w: %w", full, errors.Join(failed...))
}
