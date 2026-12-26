package machine

import (
	"context"
	"errors"
)

const (
	serviceName = "sam-machine.service"
	servicePath = "/etc/systemd/system/" + serviceName
)

func serviceDefinition(layout Layout) string {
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

func startService(ctx context.Context) error {
	return errors.Join(command(ctx, "systemctl", "daemon-reload"),
		command(ctx, "systemctl", "enable", "--quiet", serviceName),
		command(ctx, "systemctl", "restart", serviceName))
}

func serviceRuns(ctx context.Context) bool {
	return command(ctx, "systemctl", "is-active", "--quiet", serviceName) == nil
}

func stopService(ctx context.Context) error {
	return command(ctx, "systemctl", "disable", "--now", "--quiet", serviceName)
}
