package provision

import (
	"context"
	"fmt"
)

// RootlessDocker is the node's user-owned Docker daemon (internal/rootlessdocker). When
// Config.Rootless is set, provisioning sets up that daemon instead of root's.
type RootlessDocker interface {
	// Setup installs, configures and starts the user's daemon and stops root's.
	Setup(ctx context.Context) error
	// EnsureMetadataBlock adds and verifies the rule that keeps the daemon's
	// containers away from the cloud metadata service.
	EnsureMetadataBlock(ctx context.Context) error
}

// setupRootlessDocker replaces the root daemon's install step. Like that step it is
// fatal: nothing on the node works without a daemon.
func setupRootlessDocker(ctx context.Context, rootless RootlessDocker) error {
	if err := rootless.Setup(ctx); err != nil {
		return fmt.Errorf("rootless docker: %w", err)
	}
	return nil
}

// blockRootlessMetadata replaces the root daemon's metadata block service. Unlike that
// step it is fatal: a node that cannot keep workspaces away from the metadata service
// must not report ready, so it never takes a workspace.
func blockRootlessMetadata(ctx context.Context, rootless RootlessDocker) error {
	if err := rootless.EnsureMetadataBlock(ctx); err != nil {
		return fmt.Errorf("rootless docker metadata block: %w", err)
	}
	return nil
}
