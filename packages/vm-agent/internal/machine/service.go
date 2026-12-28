package machine

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"time"
)

// service is how this machine keeps the supervisor running, also after a restart.
type service interface {
	Path() string
	Definition(layout Layout) string
	Start(ctx context.Context) error
	Runs(ctx context.Context) bool
	Stop(ctx context.Context) error
}

func hostService() service {
	if runtime.GOOS == "darwin" {
		return launchdService{}
	}
	return systemdService{}
}

type systemdService struct{}

const systemdName = "sam-machine.service"

func (systemdService) Path() string { return "/etc/systemd/system/" + systemdName }

func (systemdService) Definition(layout Layout) string {
	return `[Unit]
Description=SAM machine
After=network-online.target docker.service
Wants=network-online.target
# After a reboot Docker may take a while. Never stop trying.
StartLimitIntervalSec=0

[Service]
ExecStart=` + layout.Binary() + ` machine run
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
`
}

func (systemdService) Start(ctx context.Context) error {
	return errors.Join(command(ctx, "systemctl", "daemon-reload"),
		command(ctx, "systemctl", "enable", "--quiet", systemdName),
		command(ctx, "systemctl", "restart", systemdName))
}

func (systemdService) Runs(ctx context.Context) bool {
	return command(ctx, "systemctl", "is-active", "--quiet", systemdName) == nil
}

func (systemdService) Stop(ctx context.Context) error {
	return command(ctx, "systemctl", "disable", "--now", "--quiet", systemdName)
}

type launchdService struct{}

const (
	launchdName       = "org.simple-agent-manager.machine"
	bootstrapAttempts = 10
	bootstrapPause    = 500 * time.Millisecond
)

func (launchdService) Path() string { return "/Library/LaunchDaemons/" + launchdName + ".plist" }

func (l Layout) machineLog() string { return filepath.Join(l.State(), "machine.log") }

// Definition has AbandonProcessGroup so that slots keep running while the supervisor restarts for an
// update. ProcessType counts for all that the chats start: without it macOS limits the processor and
// disk time of a service. A build alone on the Mac hardly notices (61 seconds, 58 with it), but next to
// a new simulator the same build took 199 to 208 seconds in place of 132 to 145.
func (launchdService) Definition(layout Layout) string {
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>` + launchdName + `</string>
<key>ProgramArguments</key><array><string>` + layout.Binary() + `</string><string>machine</string><string>run</string></array>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>AbandonProcessGroup</key><true/>
<key>ThrottleInterval</key><integer>2</integer><key>ProcessType</key><string>Interactive</string>
<key>StandardOutPath</key><string>` + layout.machineLog() + `</string>
<key>StandardErrorPath</key><string>` + layout.machineLog() + `</string>
</dict></plist>
`
}

// renewDefinition brings the definition of an earlier version up to date, because an update replaces
// only the program. launchd reads it when the Mac starts again.
func renewDefinition(path, definition string) error {
	if was, err := os.ReadFile(path); err != nil || string(was) == definition {
		return err
	}
	return replaceFile(path, []byte(definition), 0o644)
}

func (launchdService) Start(ctx context.Context) error {
	return startDaemon(ctx, launchdName, launchdService{}.Path())
}

func (launchdService) Runs(ctx context.Context) bool { return daemonRuns(ctx, launchdName) }

func (launchdService) Stop(ctx context.Context) error { return stopDaemon(ctx, launchdName) }

// startDaemon has launchd run what a definition says, also after a restart of the Mac.
func startDaemon(ctx context.Context, name, definition string) error {
	if err := stopDaemon(ctx, name); err != nil {
		return err
	}
	var err error
	for range bootstrapAttempts { // launchd may still be ending the old one
		if err = command(ctx, "/bin/launchctl", "bootstrap", "system", definition); err == nil {
			return nil
		}
		pause(ctx, bootstrapPause)
	}
	return err
}

func daemonRuns(ctx context.Context, name string) bool {
	return command(ctx, "/bin/launchctl", "print", "system/"+name) == nil
}

// stopDaemon tells a daemon that ended from one that was never loaded, which has nothing to stop.
func stopDaemon(ctx context.Context, name string) error {
	if !daemonRuns(ctx, name) {
		return nil
	}
	return command(ctx, "/bin/launchctl", "bootout", "system/"+name)
}
