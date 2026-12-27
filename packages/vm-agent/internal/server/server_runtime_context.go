package server

import (
	"log/slog"

	"github.com/workspace/vm-agent/internal/cache"
	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/container"
)

type serverContainerContext struct {
	resolver      func() (string, error)
	workDir, user string
	discovery     *container.Discovery
}

func newServerContainerContext(cfg *config.Config) serverContainerContext {
	// ACP still needs its execution directory, user and container resolver.
	var containerResolver func() (string, error)
	containerWorkDir := "/workspace"
	containerUser := ""
	if cfg.IsStandaloneMode() {
		if cfg.WorkspaceDir != "" {
			containerWorkDir = cfg.WorkspaceDir
		}
	} else if cfg.ContainerMode {
		containerWorkDir = cfg.ContainerWorkDir
		containerUser = cfg.ContainerUser
	}
	// Container discovery is shared by port proxy and agent sessions.
	var containerDiscoveryInstance *container.Discovery
	if cfg.ContainerMode && !cfg.IsStandaloneMode() {
		containerDiscoveryInstance = container.NewDiscovery(container.Config{
			LabelKey:    cfg.ContainerLabelKey,
			LabelValue:  cfg.ContainerLabelValue,
			CacheTTL:    cfg.ContainerCacheTTL,
			BridgeIPTTL: cfg.PortProxyCacheTTL,
		})
		containerResolver = containerDiscoveryInstance.GetContainerID
	}

	return serverContainerContext{resolver: containerResolver, workDir: containerWorkDir, user: containerUser, discovery: containerDiscoveryInstance}
}

func (s *Server) configureDevcontainerCache() {
	if s.config.DevcontainerCacheEnabled {
		s.devcontainerCache = cache.NewStore(cache.Options{
			ControlPlaneURL:       firstNonEmpty(s.config.NodeControlPlaneURL, s.config.ControlPlaneURL),
			NodeID:                s.config.NodeID,
			NodeToken:             s.getCallbackToken,
			Dir:                   s.config.DevcontainerCacheDir,
			DownloadTimeout:       s.config.DevcontainerCacheDownloadTimeout,
			UploadTimeout:         s.config.DevcontainerCachePushTimeout,
			MinFreeBytes:          s.config.DevcontainerCacheMinFreeBytes,
			APITimeout:            s.config.HTTPCallbackTimeout,
			ResponseHeaderTimeout: s.config.SessionSnapshotUploadResponseHeaderTimeout,
		})
		if s.devcontainerCache == nil {
			slog.Warn("Devcontainer cache is on but this node has no control plane or cache directory to use")
		}
	}
}
