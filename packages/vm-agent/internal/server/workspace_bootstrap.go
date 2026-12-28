package server

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"github.com/workspace/vm-agent/internal/bootlog"
	"github.com/workspace/vm-agent/internal/bootstrap"
	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/persistence"
)

// runBootstrap is the legacy boot-time workspace setup; tests replace it.
var runBootstrap = bootstrap.Run

// initializeBootWorkspace runs before HTTP serving and restores the durable
// eviction fence even for the legacy workspace prepopulated from node config.
func (s *Server) initializeBootWorkspace(cfg *config.Config) error {
	if cfg.WorkspaceID != "" {
		s.workspaces[cfg.WorkspaceID] = &WorkspaceRuntime{
			ID:                  cfg.WorkspaceID,
			Repository:          strings.TrimSpace(cfg.Repository),
			Branch:              strings.TrimSpace(cfg.Branch),
			BaseBranch:          strings.TrimSpace(cfg.BaseBranch),
			Status:              "running",
			CreatedAt:           time.Now().UTC(),
			UpdatedAt:           time.Now().UTC(),
			WorkspaceDir:        strings.TrimSpace(cfg.WorkspaceDir),
			ContainerLabelValue: strings.TrimSpace(cfg.ContainerLabelValue),
			ContainerWorkDir:    strings.TrimSpace(cfg.ContainerWorkDir),
			ContainerUser:       strings.TrimSpace(cfg.ContainerUser),
			CallbackToken:       bootWorkspaceStartupToken(cfg),
			ProjectID:           strings.TrimSpace(cfg.ProjectID),
			ChatSessionID:       strings.TrimSpace(cfg.ChatSessionID),
			TaskID:              strings.TrimSpace(cfg.TaskID),
			Lightweight:         cfg.IsStandaloneMode(),
		}
		if s.store.CallbackEncryptionUnavailable() {
			runtime := s.workspaces[cfg.WorkspaceID]
			runtime.CallbackToken = ""
			runtime.MetadataUnavailable = true
			runtime.Status = "error"
			return nil
		}
		meta, err := s.store.GetWorkspaceMetadata(cfg.WorkspaceID)
		if errors.Is(err, persistence.ErrCallbackEncryptionUnavailable) {
			runtime := s.workspaces[cfg.WorkspaceID]
			runtime.CallbackToken = ""
			runtime.MetadataUnavailable = true
			runtime.Status = "error"
			return nil
		}
		if err != nil {
			return fmt.Errorf("read initial workspace eviction state: %w", err)
		}
		if meta != nil {
			s.workspaces[cfg.WorkspaceID].EvictionGeneration = meta.EvictionGeneration
			if cfg.ResumeSessionsOnStart {
				runtime := s.workspaces[cfg.WorkspaceID]
				// The workspace's own callback token, kept from its last run. cfg.CallbackToken is
				// only the node's (in a slot, the slot secret), so it never stands in for it.
				runtime.CallbackToken = firstNonEmpty(meta.CallbackToken, bootWorkspaceStartupToken(cfg))
				// All that SAM's create call said about the repository. The Git credential checks
				// refuse a workspace that knows only part of it.
				runtime.RepoProvider, runtime.CloneURL = meta.RepoProvider, meta.CloneURL
				runtime.RepositoryHost, runtime.RepositoryPath = meta.RepositoryHost, meta.RepositoryPath
				runtime.InternalGitURL = meta.InternalGitURL
				runtime.BaseBranch = firstNonEmpty(meta.BaseBranch, cfg.BaseBranch)
				runtime.DefaultBranch = meta.DefaultBranch
			}
			s.workspaces[cfg.WorkspaceID].ProjectID = firstNonEmpty(meta.ProjectID, cfg.ProjectID)
			s.workspaces[cfg.WorkspaceID].ChatSessionID = firstNonEmpty(meta.ChatSessionID, cfg.ChatSessionID)
			if meta.Evicted {
				s.workspaces[cfg.WorkspaceID].Status = "evicted"
			}
		}

	}
	return nil
}

// BootstrapWorkspace serializes legacy bootstrap with explicit lifecycle
// operations. An evicted or already claimed workspace stays dormant until its
// admitted generation starts; successful bootstrap refreshes subsystem tokens.
func (s *Server) BootstrapWorkspace(ctx context.Context, cfg *config.Config, reporter *bootlog.Reporter) error {
	if cfg == nil {
		return fmt.Errorf("workspace bootstrap configuration is required")
	}
	if cfg.WorkspaceID != "" {
		lock := s.workspaceLifecycleLock(cfg.WorkspaceID)
		if err := lock.Lock(ctx); err != nil {
			return err
		}
		defer lock.Unlock()
		runtime, ok := s.getWorkspaceRuntime(cfg.WorkspaceID)
		if !ok {
			slog.Info("Skipping bootstrap for removed workspace", "workspace", cfg.WorkspaceID)
			return nil
		}
		if s.store != nil && s.store.CallbackEncryptionUnavailable() {
			slog.Error("Skipping boot workspace bootstrap while its credential key is unavailable; node management remains active")
			return nil
		}
		snapshot, err := s.refreshWorkspaceEvictionState(runtime)
		if err != nil {
			return err
		}
		if snapshot.Status != "running" && snapshot.Status != "recovery" || snapshot.ProvisioningActive {
			slog.Info("Skipping bootstrap for inactive or claimed workspace", "workspace", cfg.WorkspaceID, "status", snapshot.Status)
			return nil
		}
	}
	if err := runBootstrap(ctx, cfg, reporter); err != nil {
		return err
	}
	s.UpdateAfterBootstrap(cfg)
	s.startGitHubCLIInstall(cfg.WorkspaceID, *cfg)
	return nil
}
