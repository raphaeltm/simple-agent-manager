package machine

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/workspace/vm-agent/internal/auth"
	"github.com/workspace/vm-agent/internal/sysinfo"
)

const (
	heartbeatInterval  = 30 * time.Second
	readyRetryInterval = 2 * time.Second
	renewInterval      = 2 * time.Minute
	tunnelRetryMax     = 30 * time.Second
	removedInterval    = 15 * time.Minute
)

// errUpdated ends the supervisor so that the service manager starts the new binary. Slots go on.
var errUpdated = errors.New("agent updated")

var errRemoved = errors.New("this machine is no longer registered")

func run(layout Layout) error {
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	failed := make(chan error, 4)
	if err := layout.beginTrial(ctx, trialPeriod, func(err error) { failed <- err }); err != nil {
		return err
	}
	id, err := layout.loadIdentity()
	if err != nil {
		return err
	}
	if err := layout.create(); err != nil {
		return err
	}
	if err := layout.restoreNativeExecutable(ctx); err != nil {
		// This process has already executed. An optional repair must not stop
		// an existing machine or prevent its trial from reaching rollback.
		slog.Error("machine: native executable label not repaired; this running version continues", "path", layout.Binary(), "error", err)
	}
	l, err := newLauncher(ctx, layout)
	if err != nil {
		return err
	}
	if runtime.GOOS == "darwin" && layout.signAtStart(ctx, time.Now()) {
		// The service manager starts it again from the signed file, as after an update.
		slog.Info("machine: starting again from the signed program")
		return errUpdated
	}
	if runtime.GOOS == "darwin" {
		if err := renewDefinition(launchdService{}.Path(), launchdService{}.Definition(layout)); err != nil {
			slog.Error("machine: service definition not renewed", "error", err)
		}
	}
	cp := newControlPlane(layout, id)
	slots := newSlotManager(layout, cp, l)
	if err := slots.begin(ctx); err != nil {
		return err
	}
	origin := strings.TrimRight(id.ControlPlaneURL, "/")
	unprivileged, err := nobody()
	if err != nil {
		return err
	}
	jwt, err := auth.NewJWTValidator(origin+"/.well-known/jwks.json", id.NodeID, origin, "workspace-terminal")
	if err != nil {
		return err
	}
	defer jwt.Close()

	serve := func(listener net.Listener, handler http.Handler, readTimeout time.Duration) {
		server := &http.Server{Handler: handler, ReadHeaderTimeout: 10 * time.Second, ReadTimeout: readTimeout}
		context.AfterFunc(ctx, func() { _ = server.Close() })
		go func() { failed <- server.Serve(listener) }()
	}
	slots.resumeToolUpdate(ctx)
	brokerListener, err := listenForLauncher(ctx, l, layout)
	if err != nil {
		return err
	}
	forSlots := &broker{cp: cp, slots: slots, verify: verifyWorkspaceTokenWith(jwt)}
	serve(brokerListener, forSlots, time.Minute)
	chatListener, err := listenForChats(l, layout)
	if err != nil {
		return err
	}
	if chatListener != nil {
		serve(chatListener, forSlots, time.Minute)
	}
	tunnelListener, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", id.Tunnel.Port))
	if err != nil {
		return err
	}
	serve(tunnelListener, (&server{id: id, cp: cp, slots: slots, jwt: jwt, base: ctx}).routes(), 0) // it carries browser sockets and uploads
	go prepare(ctx, l, id.ControlPlaneURL, func() { go slots.keep(ctx) }, func() { close(slots.prepared) })
	go keepTunnel(ctx, layout, id, unprivileged)
	go keepAwake(ctx)
	go macDocker{layout}.keep(ctx)
	go func() { failed <- stayRegistered(ctx, layout, cp, slots) }()

	select {
	case <-ctx.Done():
		return nil
	case err := <-failed:
		return err
	}
}

// listenForSlotsWith opens the broker's socket for the slots. Which slot is calling, the broker knows by
// its secret.
func listenForSlotsWith(ctx context.Context, layout Layout, listen func(string, string) (net.Listener, error)) (listener net.Listener, err error) {
	path := layout.BrokerSocket()
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	listener, err = listen("unix", path)
	if err != nil {
		return nil, err
	}
	opened := listener
	defer func() {
		if err != nil {
			_ = opened.Close()
			listener = nil
		}
	}()
	// Close the listener if applying the platform-specific access controls fails.
	if runtime.GOOS == "darwin" { // each slot is another user
		return listener, accountLauncher{layout}.openBroker(ctx)
	}
	if err := os.Chmod(path, 0o600); err != nil {
		return nil, err
	}
	if os.Geteuid() != 0 {
		return listener, nil
	}
	return listener, os.Chown(path, slotUserID, slotUserID)
}

// listenForChats opens the broker's socket for chats with user ids of their own, if there can be any.
func listenForChats(l launcher, layout Layout) (net.Listener, error) {
	if _, ok := l.(containerLauncher); !ok {
		return nil, nil
	}
	if reserved, err := reservedChatIDs(); err != nil || reserved == 0 {
		return nil, err
	}
	dir := layout.chatRun()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, err
	}
	path := filepath.Join(dir, filepath.Base(layout.BrokerSocket()))
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	listener, err := listenLabelled(l, func(listen listenFunc) (net.Listener, error) { return listen("unix", path) })
	if err != nil {
		return nil, err
	}
	if err := os.Chmod(path, 0o666); err != nil {
		return nil, errors.Join(err, listener.Close())
	}
	return listener, nil
}

// keepTunnel runs the connector and starts it again whenever it ends. cloudflared reconnects by
// itself after a network change or sleep.
func keepTunnel(ctx context.Context, layout Layout, id *Identity, as *syscall.SysProcAttr) {
	delay := time.Second
	for ctx.Err() == nil {
		started := time.Now()
		cmd, err := connector(ctx, runtime.GOOS, layout.Cloudflared(), "tunnel", "--no-autoupdate", "run")
		if err != nil {
			slog.Error("machine: tunnel", "error", err)
			pause(ctx, tunnelRetryMax)
			continue
		}
		// In the environment, not the arguments: every user on the machine can list arguments.
		cmd.Env = []string{"TUNNEL_TOKEN=" + id.Tunnel.ConnectorToken, "HOME=/nonexistent", "PATH=/usr/bin:/bin"}
		cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
		cmd.SysProcAttr = as
		err = cmd.Run()
		if ctx.Err() != nil {
			return
		}
		if time.Since(started) > time.Minute {
			delay = time.Second
		}
		slog.Warn("machine: tunnel ended, starting it again", "error", err, "in", delay)
		pause(ctx, delay)
		delay = min(2*delay, tunnelRetryMax)
	}
}

// endWithInput runs a program that is killed as soon as its input closes.
const endWithInput = `exec 3<&0; (read -r _ <&3; kill -9 $$) >/dev/null 2>&1 & exec "$@" 3<&- </dev/null`

// connector is the tunnel's program. If it outlived the supervisor, it would pass what SAM sends to
// whichever program takes the supervisor's port next. On Linux systemd ends it. launchd would end the
// slots with it, so SAM tells it not to (launchdService.Definition), and the connector ends by itself:
// the other end of its input closes with this process, however that ends.
func connector(ctx context.Context, system, name string, args ...string) (*exec.Cmd, error) {
	if system != "darwin" {
		return exec.CommandContext(ctx, name, args...), nil
	}
	cmd := exec.CommandContext(ctx, "/bin/sh", slices.Concat([]string{"-c", endWithInput, "sh", name}, args)...)
	_, err := cmd.StdinPipe()
	return cmd, err
}

// keepAwake stops a Mac on mains power from falling asleep by itself while it is in use for SAM.
// caffeinate watches this process, and ends with it.
func keepAwake(ctx context.Context) {
	for runtime.GOOS == "darwin" && ctx.Err() == nil {
		if err := command(ctx, "/usr/bin/caffeinate", "-s", "-w", strconv.Itoa(os.Getpid())); err != nil && ctx.Err() == nil {
			slog.Warn("machine: this Mac may fall asleep", "error", err)
		}
		pause(ctx, time.Minute)
	}
}

// stayRegistered reports to SAM until the machine is removed or needs its new version.
func stayRegistered(ctx context.Context, layout Layout, cp *controlPlane, slots *slotManager) error {
	observer := newMacToolObserver(slots.tools.host)
	defer observer.stop()
	ready := false
	var renewed time.Time
	for ctx.Err() == nil {
		if time.Since(renewed) > renewInterval {
			err := renewAndUpdate(ctx, layout, cp, slots)
			observer.renewed(ctx, err)
			if err == nil || errors.Is(err, errRemoved) || errors.Is(err, errUpdated) { // SAM answered
				slots.heard(errors.Is(err, errRemoved))
			}
			switch {
			case errors.Is(err, errUpdated):
				return err
			case errors.Is(err, errRemoved):
				// Ask rarely from now on: the files and any unpushed work are the owner's to keep, or
				// to delete with `machine uninstall`.
				slog.Error("machine: this machine was removed from SAM, stopping its workspaces")
				pause(ctx, removedInterval)
				continue
			case err != nil:
				slog.Warn("machine: SAM could not be reached", "error", err)
			default:
				renewed = time.Now()
			}
		}
		if !ready {
			err := cp.post(ctx, cp.nodePath()+"/ready", cp.token(), map[string]string{"agentVersion": sysinfo.Version}, nil)
			if ready = err == nil; !ready {
				slog.Warn("machine: ready not accepted", "error", err)
			}
		}
		if err := heartbeat(ctx, cp, slots); err != nil {
			slog.Warn("machine: heartbeat failed", "error", err)
			renewed = time.Time{} // most likely an expired token
		}
		if ready {
			pause(ctx, heartbeatInterval)
		} else {
			pause(ctx, readyRetryInterval)
		}
	}
	return nil
}

func pause(ctx context.Context, wait time.Duration) {
	select {
	case <-ctx.Done():
	case <-time.After(wait):
	}
}

// renewAndUpdate gets a fresh token and installs what SAM wants here. It returns errUpdated when the
// service must start again for that, and errRemoved when the owner removed this machine.
func renewAndUpdate(ctx context.Context, layout Layout, cp *controlPlane, slots *slotManager) error {
	running := []string{}
	for _, slot := range slots.list() {
		running = append(running, slot.WorkspaceID)
	}
	want, err := cp.renew(ctx, slots.kept(), running[:min(len(running), keptReportLimit)], slots.tools.report(ctx), layout.reportLock(slots.tools.host.system))
	var status *statusError
	if errors.As(err, &status) && (status.status == http.StatusUnauthorized || status.status == http.StatusGone) {
		return errRemoved
	}
	if err != nil {
		return err
	}
	trimLog(layout.machineLog()) // nothing on a Mac does that for a service
	trimLog(macDocker{layout}.log())
	layout.passTrial() // from here on it can get the next version, whatever else is wrong with it
	go slots.tidy(ctx, want.Kept)
	// Not while a workspace is being created: that would not survive the restart. And not while a tool
	// is updated or Docker of a Mac is switched, so that only one thing at a time changes here.
	if slots.startingCount() > 0 || slots.startsHeld() != nil || runsApart(layout) {
		return nil
	}
	updated, err := update(ctx, layout, cp, want)
	if err != nil { // the version that runs now goes on
		slog.Error("machine: update failed", "error", err)
	}
	if updated {
		return errUpdated
	}
	slots.takeToolUpdate(ctx, want.ToolUpdate)
	return nil
}

// update puts the versions SAM wants in place, and reports whether the service must restart for it.
func update(ctx context.Context, layout Layout, cp *controlPlane, want wanted) (bool, error) {
	updated := false
	if want.Cloudflared.SHA256 != "" && want.Cloudflared.SHA256 != cp.id.Cloudflared.SHA256 {
		if err := layout.installConnector(ctx, want.Cloudflared); err != nil {
			return false, fmt.Errorf("tunnel connector %s: %w", want.Cloudflared.Version, err)
		}
		if err := cp.adoptConnector(want.Cloudflared); err != nil {
			return false, err
		}
		slog.Info("machine: tunnel connector updated", "to", want.Cloudflared.Version)
		updated = true
	}
	if want.AgentRelease == "" || want.AgentRelease == sysinfo.Version || layout.failedLately(want.AgentRelease) {
		return updated, nil
	}
	// A file that does not run here must never replace the one that does.
	next := layout.Binary() + ".next"
	defer os.Remove(next)
	if err := download(ctx, agentDownloadURL(cp.id.ControlPlaneURL, want.AgentRelease), "", next, 0o755); err != nil {
		return updated, fmt.Errorf("agent %s: %w", want.AgentRelease, err)
	}
	// Signed before it is run, so that the file the version check runs is the file put in place. A
	// failure is tried again at the next renewal, as a download that does not run is.
	if err := hardenBinary(ctx, next); err != nil {
		return updated, fmt.Errorf("agent %s: %w", want.AgentRelease, err)
	}
	version, err := output(ctx, next, "machine", "version")
	if err != nil {
		return updated, fmt.Errorf("agent %s does not run here: %w", want.AgentRelease, err)
	}
	if version != want.AgentRelease {
		return updated, fmt.Errorf("agent %s: the download is version %s", want.AgentRelease, version)
	}
	// Nobody can add a lock between the two steps.
	if err := layout.changeLock(func() error {
		if err := errors.Join(layout.keepsLock(ctx, next), keepsChatDocker(ctx, next)); err != nil {
			// Counts as tried, so that it is not downloaded again every few minutes.
			_ = writeJSONFile(layout.trialFile(), trial{Version: want.AgentRelease, FailedAt: time.Now().UTC()})
			return fmt.Errorf("agent %s: %w", want.AgentRelease, err)
		}
		return layout.replaceBinary(next, want.AgentRelease)
	}); err != nil {
		return updated, err
	}
	slog.Info("machine: updated", "from", sysinfo.Version, "to", want.AgentRelease)
	return true, nil
}

func heartbeat(ctx context.Context, cp *controlPlane, slots *slotManager) error {
	body := map[string]any{"nodeId": cp.id.NodeID, "agentVersion": sysinfo.Version,
		"activeWorkspaces": len(slots.list()), "creatingWorkspaces": slots.startingCount()}
	if metrics, err := collector.CollectQuick(); err == nil {
		kept, bytes := slots.kept(), int64(0)
		for _, files := range kept {
			bytes += files.Bytes
		}
		body["metrics"] = map[string]any{"cpuLoadAvg1": metrics.CPULoadAvg1,
			"memoryPercent": metrics.MemoryPercent, "diskPercent": metrics.DiskPercent,
			"keptChats": len(kept), "keptBytes": bytes, "workspaceMemory": slots.memory(ctx)}
	}
	var answer struct {
		RefreshedToken string `json:"refreshedToken"`
	}
	if err := cp.post(ctx, cp.nodePath()+"/heartbeat", cp.token(), body, &answer); err != nil {
		return err
	}
	return cp.adoptToken(answer.RefreshedToken)
}
