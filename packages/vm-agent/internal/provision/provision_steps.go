package provision

import (
	"context"

	"github.com/workspace/vm-agent/internal/dockersetup"
)

// hostSteps are the host changes provisioning makes, one function per step. Run uses
// the real ones; tests replace them to drive Run without changing the machine.
type hostSteps struct {
	packages             func(context.Context) error
	installDocker        func(context.Context) error
	buildx               func(context.Context) error
	compose              func(context.Context) error
	modelRunner          func(context.Context) error
	firewall             func(ctx context.Context, vmAgentPort, cfIPFetchTimeout string) error
	tlsPermissions       func() error
	nodeJS               func(context.Context) error
	devcontainerCLI      func(context.Context) error
	pullBaseImage        func(context.Context) error
	journald             func() error
	restartDocker        func(context.Context) error
	metadataBlockService func(context.Context) error
}

var hostStepsDefault = hostSteps{
	packages:             installPackages,
	installDocker:        installDocker,
	buildx:               dockersetup.EnsureBuildx,
	compose:              dockersetup.EnsureModernCompose,
	modelRunner:          dockersetup.EnsureDockerModelRunner,
	firewall:             installFirewall,
	tlsPermissions:       hardenTLSPermissions,
	nodeJS:               installNodeJS,
	devcontainerCLI:      installDevcontainerCLI,
	pullBaseImage:        pullBaseImage,
	journald:             restartJournald,
	restartDocker:        restartDocker,
	metadataBlockService: enableMetadataBlock,
}
