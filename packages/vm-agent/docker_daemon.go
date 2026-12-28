package main

import (
	"context"
	"log/slog"
	"os"

	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/provision"
	"github.com/workspace/vm-agent/internal/rootlessdocker"
	"github.com/workspace/vm-agent/internal/server"
)

// prepareDockerDaemon chooses the Docker daemon a workspace node runs on. A node the
// control plane created for rootless Docker gets the Docker user and DOCKER_HOST
// pointing at that user's daemon, before the server or provisioning can run a docker
// command. Every other node keeps root's daemon and reports so.
//
// If the Docker user cannot be prepared, provisioning fails with the reason and the
// node never reports ready: it does not fall back to root's daemon.
//
// The returned network is where container addresses live, for the port proxy; it is
// nil when they are in the agent's own namespace.
func prepareDockerDaemon(cfg *config.Config) (provision.RootlessDocker, server.DockerModeReporter, server.WorkspaceNetwork) {
	if !cfg.Docker.Rootless() {
		return nil, rootlessdocker.RootReporter{}, nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), cfg.SystemProvisioningTimeout)
	defer cancel()
	host, err := rootlessdocker.Prepare(ctx, cfg.Docker)
	if err != nil {
		slog.Error("rootless docker: cannot prepare the Docker user", "error", err)
		unavailable := rootlessdocker.Unavailable{Err: err}
		return unavailable, unavailable, nil
	}
	if err := os.Setenv("DOCKER_HOST", host.DockerHost()); err != nil {
		slog.Error("rootless docker: cannot set DOCKER_HOST", "error", err)
		unavailable := rootlessdocker.Unavailable{Err: err}
		return unavailable, unavailable, nil
	}
	slog.Info("rootless docker: workspaces run on the Docker user's daemon",
		"user", cfg.Docker.RootlessUser, "uid", host.UID(), "dockerHost", host.DockerHost())
	return host, host, host
}
