package server

import (
	"archive/tar"
	"context"
	"os/user"

	"github.com/workspace/vm-agent/internal/rootlessdocker"
)

// rootlessDebugJournalLines bounds the Docker user's journal in a debug package, like the
// system journal's own line limit above it.
const rootlessDebugJournalLines = "5000"

// noPager keeps systemctl and journalctl from waiting on a pager when their output is captured.
const noPager = "--no-pager"

// addRootlessDockerDiagnostics adds what a debug package needs to explain a node that runs
// workspaces on the user-owned Docker daemon: the mode the agent reports, the daemon's user
// units and journal, and the firewall rule that keeps the Docker user off the metadata
// service. docker ps and inspect in the package already reach this daemon, because the agent
// runs with its DOCKER_HOST. Nodes on root's daemon add nothing.
func (s *Server) addRootlessDockerDiagnostics(ctx context.Context, tw *tar.Writer) {
	if s.config == nil || !s.config.Docker.Rootless() {
		return
	}
	report := map[string]string{"configuredMode": s.config.Docker.Mode, "user": s.config.Docker.RootlessUser}
	if box := s.dockerModeReporter.Load(); box != nil && box.reporter != nil {
		report["appliedMode"], report["problem"] = box.reporter.Report(ctx)
	}
	addJSONToTar(tw, "rootless-docker-report.json", report)

	// The user name comes from the agent's own configuration and is passed as one argument,
	// never through a shell.
	name := s.config.Docker.RootlessUser
	addCommandOutputToTar(ctx, tw, "rootless-docker-status.txt",
		"systemctl", "--machine", name+"@", "--user", "status", rootlessdocker.DaemonUnit, noPager, "-l")
	addCommandOutputToTar(ctx, tw, "rootless-docker-firewall.txt", "iptables", "-S", "OUTPUT")
	addCommandOutputToTar(ctx, tw, "rootless-docker-firewall6.txt", "ip6tables", "-S", "OUTPUT")

	account, err := user.Lookup(name)
	if err != nil {
		addStringToTar(tw, "rootless-docker-units.txt", "look up Docker user "+name+": "+err.Error()+"\n")
		return
	}
	addCommandOutputToTar(ctx, tw, "rootless-docker-units.txt",
		"systemctl", "status", "sam-docker-metadata-block.service", "user@"+account.Uid+".service", noPager, "-l")
	// Disk use of the daemon's data root, which lives in the user's home on the node disk.
	addCommandOutputToTar(ctx, tw, "rootless-docker-disk.txt",
		"du", "-sh", "--one-file-system", account.HomeDir+"/.local/share/docker")
	addCommandOutputToTar(ctx, tw, "rootless-docker-journal.log",
		"journalctl", "_UID="+account.Uid, "-n", rootlessDebugJournalLines, noPager, "-o", "short-iso")
}
