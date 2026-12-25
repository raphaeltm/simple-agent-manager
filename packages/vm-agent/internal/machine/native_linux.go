package machine

import (
	"context"
	"errors"
	"fmt"
	"os/exec"
	"os/user"
	"path/filepath"
	"strings"
)

// systemdLauncher runs a slot as a transient systemd service: its own user, a private /tmp, a
// read-only system, no way to gain privileges, and one control group that Stop ends as a whole.
type systemdLauncher struct{ layout Layout }

func newNativeLauncher(layout Layout) launcher { return systemdLauncher{layout} }

func slotUser(index int) string { return fmt.Sprintf("sam-ws-%d", index) }

func warmPlatform(context.Context, Layout) error { return nil }

func deleteSlotUser(ctx context.Context, name string) error { return command(ctx, "userdel", name) }

func (systemdLauncher) Prepare(ctx context.Context, spec launchSpec) error {
	name := slotUser(spec.Index)
	if _, err := user.Lookup(name); err != nil {
		if err := command(ctx, "useradd", "--system", "--user-group", "--no-create-home", "--shell", "/bin/bash", name); err != nil {
			return err
		}
	}
	return command(ctx, "chown", "-R", name+":"+name, spec.Dir)
}

func (s systemdLauncher) Start(ctx context.Context, spec launchSpec) error {
	_ = s.Stop(ctx, spec.WorkspaceID, spec.Index)
	properties := []string{
		"EnvironmentFile=" + spec.EnvFile,
		"WorkingDirectory=" + spec.Dir,
		"NoNewPrivileges=yes", "PrivateTmp=yes", "PrivateDevices=yes",
		"ProtectSystem=strict", "ProtectHome=yes", "ReadWritePaths=" + spec.Dir,
		"InaccessiblePaths=" + s.layout.State(),
		"ProtectProc=invisible", "ProtectKernelTunables=yes", "ProtectControlGroups=yes",
		"RestrictSUIDSGID=yes",
		// A cloud host's metadata service hands out that host's credentials.
		"IPAddressDeny=169.254.0.0/16",
		"Restart=on-failure", "RestartSec=2", "KillMode=control-group", "TimeoutStopSec=15",
		"UMask=0077", "TasksMax=4096",
	}
	if spec.MemoryMaxMB > 0 {
		properties = append(properties, fmt.Sprintf("MemoryMax=%dM", spec.MemoryMaxMB))
	}
	args := []string{"--unit", slotUnit(spec.WorkspaceID), "--collect", "--quiet",
		"--uid", slotUser(spec.Index), "--gid", slotUser(spec.Index)}
	for _, property := range properties {
		args = append(args, "--property", property)
	}
	return command(ctx, "systemd-run", append(append(args, "--", spec.Binary), spec.Args...)...)
}

func (systemdLauncher) Stop(ctx context.Context, workspaceID string, _ int) error {
	unit := slotUnit(workspaceID) + ".service"
	err := command(ctx, "systemctl", "stop", unit)
	if err != nil && strings.Contains(err.Error(), "not loaded") {
		return nil
	}
	if err != nil {
		return err
	}
	// `stop` can return with a unit in "failed"; what matters is that no process is left.
	var exit *exec.ExitError
	if err := exec.CommandContext(ctx, "systemctl", "is-active", "--quiet", unit).Run(); !errors.As(err, &exit) {
		return fmt.Errorf("%s is still running", unit)
	}
	_ = command(ctx, "systemctl", "reset-failed", unit)
	return nil
}

const serviceName = "sam-machine.service"

func servicePath() string { return filepath.Join("/etc/systemd/system", serviceName) }

func serviceDefinition(layout Layout) string {
	return `[Unit]
Description=SAM machine
After=network-online.target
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
