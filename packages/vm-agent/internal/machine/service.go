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

[Service]
ExecStart=` + layout.Binary() + ` machine run --root ` + layout.Root + `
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

func stopService(ctx context.Context) error {
	return command(ctx, "systemctl", "disable", "--now", "--quiet", serviceName)
}
