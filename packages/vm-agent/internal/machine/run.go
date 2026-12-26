package machine

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/workspace/vm-agent/internal/auth"
	"github.com/workspace/vm-agent/internal/sysinfo"
)

const (
	heartbeatInterval = 30 * time.Second
	renewInterval     = 2 * time.Minute
	tunnelRetryMax    = 30 * time.Second
	removedInterval   = 15 * time.Minute
)

// errUpdated ends the supervisor so that the service manager starts the new binary. Slots go on.
var errUpdated = errors.New("agent updated")

func run(layout Layout) error {
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	id, err := layout.loadIdentity()
	if err != nil {
		return err
	}
	if err := layout.create(); err != nil {
		return err
	}
	l, err := newContainerLauncher(ctx, layout)
	if err != nil {
		return err
	}
	cp := newControlPlane(layout, id)
	slots := newSlotManager(layout, id, l)
	origin := strings.TrimRight(id.ControlPlaneURL, "/")
	jwt, err := auth.NewJWTValidator(origin+"/.well-known/jwks.json", id.NodeID, origin, "workspace-terminal")
	if err != nil {
		return err
	}
	defer jwt.Close()

	failed := make(chan error, 3)
	serve := func(listener net.Listener, handler http.Handler) {
		server := &http.Server{Handler: handler, ReadHeaderTimeout: 10 * time.Second}
		context.AfterFunc(ctx, func() { _ = server.Close() })
		go func() { failed <- server.Serve(listener) }()
	}
	if err := slots.adopt(); err != nil {
		return err
	}
	brokerListener, err := listenForSlots(layout.BrokerSocket())
	if err != nil {
		return err
	}
	serve(brokerListener, &broker{cp: cp, slots: slots})
	tunnelListener, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", id.Tunnel.Port))
	if err != nil {
		return err
	}
	serve(tunnelListener, (&server{id: id, cp: cp, slots: slots, jwt: jwt, base: ctx}).routes())
	go slots.keep(ctx)
	go keepTunnel(ctx, layout, id)
	go warmInBackground(ctx, layout)
	go func() { failed <- stayRegistered(ctx, layout, cp, slots) }()

	select {
	case <-ctx.Done():
		return nil
	case err := <-failed:
		return err
	}
}

// listenForSlots opens the broker's socket. Every user on this machine may connect: the broker
// answers only to a slot's secret.
func listenForSlots(path string) (net.Listener, error) {
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	listener, err := net.Listen("unix", path)
	if err != nil {
		return nil, err
	}
	return listener, os.Chmod(path, 0o666)
}

// warmInBackground uses a separate process, because an install needs its own PATH and HOME.
func warmInBackground(ctx context.Context, layout Layout) {
	cmd := exec.CommandContext(ctx, layout.Binary(), "machine", "warm", "--root", layout.Root)
	cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
	if err := cmd.Run(); err != nil && ctx.Err() == nil {
		slog.Warn("machine: shared agents not ready; workspaces install their own", "error", err)
	}
}

// keepTunnel runs the connector and starts it again whenever it ends. cloudflared reconnects by
// itself after a network change or sleep.
func keepTunnel(ctx context.Context, layout Layout, id *Identity) {
	delay := time.Second
	for ctx.Err() == nil {
		started := time.Now()
		cmd := exec.CommandContext(ctx, layout.Cloudflared(), "tunnel", "--no-autoupdate", "run")
		// In the environment, not the arguments: every user on the machine can list arguments.
		cmd.Env = []string{"TUNNEL_TOKEN=" + id.Tunnel.ConnectorToken, "HOME=/nonexistent", "PATH=/usr/bin:/bin"}
		cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
		cmd.SysProcAttr = nobody()
		err := cmd.Run()
		if ctx.Err() != nil {
			return
		}
		if time.Since(started) > time.Minute {
			delay = time.Second
		}
		slog.Warn("machine: tunnel ended, starting it again", "error", err, "in", delay)
		select {
		case <-ctx.Done():
		case <-time.After(delay):
		}
		delay = min(2*delay, tunnelRetryMax)
	}
}

// stayRegistered reports to SAM until the machine is removed or needs its new version.
func stayRegistered(ctx context.Context, layout Layout, cp *controlPlane, slots *slotManager) error {
	node := "/api/nodes/" + url.PathEscape(cp.id.NodeID)
	ready := false
	var renewed time.Time
	for ctx.Err() == nil {
		if time.Since(renewed) > renewInterval {
			release, err := cp.renew(ctx)
			var status *statusError
			if errors.As(err, &status) && (status.status == http.StatusUnauthorized || status.status == http.StatusGone) {
				// The owner removed this machine. Ask rarely from now on: the files and any unpushed
				// work are theirs to keep, or to delete with `machine uninstall`.
				slog.Error("machine: this machine was removed from SAM", "error", err)
				select {
				case <-ctx.Done():
				case <-time.After(removedInterval):
				}
				continue
			}
			if err != nil {
				slog.Warn("machine: SAM could not be reached", "error", err)
			} else {
				renewed = time.Now()
				if release != "" && release != sysinfo.Version {
					if err := download(ctx, agentDownloadURL(cp.id.ControlPlaneURL, release), "", layout.Binary(), 0o755); err != nil {
						slog.Error("machine: update failed", "release", release, "error", err)
					} else {
						slog.Info("machine: updated", "from", sysinfo.Version, "to", release)
						return errUpdated
					}
				}
			}
		}
		if !ready {
			err := cp.post(ctx, node+"/ready", cp.token(), map[string]string{"agentVersion": sysinfo.Version}, nil)
			if ready = err == nil; !ready {
				slog.Warn("machine: ready not accepted", "error", err)
			}
		}
		if err := heartbeat(ctx, cp, slots, node); err != nil {
			slog.Warn("machine: heartbeat failed", "error", err)
			renewed = time.Time{} // most likely an expired token
		}
		wait := heartbeatInterval
		if !ready {
			wait = 2 * time.Second
		}
		select {
		case <-ctx.Done():
		case <-time.After(wait):
		}
	}
	return nil
}

func heartbeat(ctx context.Context, cp *controlPlane, slots *slotManager, node string) error {
	body := map[string]any{"nodeId": cp.id.NodeID, "agentVersion": sysinfo.Version,
		"activeWorkspaces": len(slots.list()), "creatingWorkspaces": 0}
	if metrics, err := collector.CollectQuick(); err == nil {
		body["metrics"] = map[string]float64{"cpuLoadAvg1": metrics.CPULoadAvg1,
			"memoryPercent": metrics.MemoryPercent, "diskPercent": metrics.DiskPercent}
	}
	var answer struct {
		RefreshedToken string `json:"refreshedToken"`
	}
	if err := cp.post(ctx, node+"/heartbeat", cp.token(), body, &answer); err != nil {
		return err
	}
	return cp.adoptToken(answer.RefreshedToken)
}
