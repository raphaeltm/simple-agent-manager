package server

import (
	"context"
	"fmt"
	"github.com/workspace/vm-agent/internal/container"
	"strings"
)

func (s *Server) containerResolverForLabel(labelValue string) func() (string, error) {
	resolver := s.containerResolverForLabelContext(labelValue)
	if resolver == nil {
		return nil
	}
	return func() (string, error) {
		return resolver(context.Background())
	}
}

func (s *Server) containerResolverForLabelContext(labelValue string) func(context.Context) (string, error) {
	if !s.config.ContainerMode {
		return nil
	}

	requestedLabel := strings.TrimSpace(labelValue)
	labelCandidates := []string{}
	if requestedLabel != "" {
		// Workspace-scoped lookups must be strict to avoid cross-workspace routing
		// when multiple containers share repo-derived or legacy label values.
		labelCandidates = containerLabelCandidates(requestedLabel)
	} else {
		labelCandidates = containerLabelCandidates(
			s.config.ContainerLabelValue,
			s.config.WorkspaceDir,
			"/workspace",
		)
	}
	if len(labelCandidates) == 0 {
		return nil
	}

	discoveries := make([]*container.Discovery, 0, len(labelCandidates))
	for _, candidate := range labelCandidates {
		discoveries = append(discoveries, container.NewDiscovery(container.Config{
			LabelKey:   s.config.ContainerLabelKey,
			LabelValue: candidate,
			CacheTTL:   s.config.ContainerCacheTTL,
		}))
	}

	return func(ctx context.Context) (string, error) {
		if ctx == nil {
			ctx = context.Background()
		}
		var lastErr error
		for _, discovery := range discoveries {
			containerID, err := discovery.GetContainerIDContext(ctx)
			if err == nil {
				return containerID, nil
			}
			if ctxErr := ctx.Err(); ctxErr != nil {
				return "", ctxErr
			}
			lastErr = err
		}
		if lastErr != nil {
			return "", lastErr
		}
		return "", fmt.Errorf("no container label candidates configured")
	}
}

func containerLabelCandidates(values ...string) []string {
	candidates := make([]string, 0, len(values))
	seen := make(map[string]struct{}, len(values))
	for _, value := range values {
		trimmed := strings.TrimSpace(value)
		if trimmed == "" {
			continue
		}
		if _, ok := seen[trimmed]; ok {
			continue
		}
		seen[trimmed] = struct{}{}
		candidates = append(candidates, trimmed)
	}
	return candidates
}
