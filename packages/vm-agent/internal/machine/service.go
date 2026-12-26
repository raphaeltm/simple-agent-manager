package machine

import (
	"context"
	"errors"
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
// update.
func (launchdService) Definition(layout Layout) string {
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>` + launchdName + `</string>
<key>ProgramArguments</key><array><string>` + layout.Binary() + `</string><string>machine</string><string>run</string></array>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>AbandonProcessGroup</key><true/>
<key>ThrottleInterval</key><integer>2</integer>
<key>StandardOutPath</key><string>` + layout.machineLog() + `</string>
<key>StandardErrorPath</key><string>` + layout.machineLog() + `</string>
</dict></plist>
`
}

func (s launchdService) Start(ctx context.Context) error {
	if s.Runs(ctx) {
		if err := s.Stop(ctx); err != nil {
			return err
		}
	}
	var err error
	for range bootstrapAttempts { // launchd may still be ending the old one
		if err = command(ctx, "/bin/launchctl", "bootstrap", "system", s.Path()); err == nil {
			return nil
		}
		pause(ctx, bootstrapPause)
	}
	return err
}

func (launchdService) Runs(ctx context.Context) bool {
	return command(ctx, "/bin/launchctl", "print", "system/"+launchdName) == nil
}

// Stop is told apart from a service that was never loaded, which has nothing to stop.
func (s launchdService) Stop(ctx context.Context) error {
	if !s.Runs(ctx) {
		return nil
	}
	return command(ctx, "/bin/launchctl", "bootout", "system/"+launchdName)
}
