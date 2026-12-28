package server

import (
	"context"
	"fmt"
	"net/url"
	"strings"

	"github.com/workspace/vm-agent/internal/acp"
	"github.com/workspace/vm-agent/internal/bootstrap"
)

type projectRuntimeEnvVarPayload struct {
	Key      string `json:"key"`
	Value    string `json:"value"`
	IsSecret bool   `json:"isSecret"`
}

type projectRuntimeFilePayload struct {
	Path     string `json:"path"`
	Content  string `json:"content"`
	IsSecret bool   `json:"isSecret"`
}

type projectRuntimeAssetsPayload struct {
	NetworkAudit        bool                          `json:"networkAudit"`
	NetworkAuditMaxRows int                           `json:"networkAuditMaxRows"`
	WorkspaceID         string                        `json:"workspaceId"`
	EnvVars             []projectRuntimeEnvVarPayload `json:"envVars"`
	Files               []projectRuntimeFilePayload   `json:"files"`
}

type projectRuntimeAssets struct {
	NetworkAudit        bool
	NetworkAuditMaxRows int
	EnvVars             []bootstrap.ProjectRuntimeEnvVar
	Files               []bootstrap.ProjectRuntimeFile
}

func (s *Server) fetchProjectRuntimeAssetsForWorkspace(
	ctx context.Context,
	workspaceID string,
	callbackToken string,
	agentSessionID string,
) (projectRuntimeAssets, error) {
	targetWorkspaceID := strings.TrimSpace(workspaceID)
	if targetWorkspaceID == "" {
		targetWorkspaceID = strings.TrimSpace(s.config.WorkspaceID)
	}
	if targetWorkspaceID == "" {
		return projectRuntimeAssets{}, fmt.Errorf("workspace id is required for runtime-assets request")
	}

	effectiveToken := strings.TrimSpace(callbackToken)
	if effectiveToken == "" {
		effectiveToken = s.callbackTokenForWorkspace(targetWorkspaceID)
	}
	if effectiveToken == "" {
		return projectRuntimeAssets{}, fmt.Errorf("callback token is required for runtime-assets request")
	}

	endpointURL := fmt.Sprintf(
		"%s/api/workspaces/%s/runtime-assets",
		strings.TrimRight(s.config.ControlPlaneURL, "/"),
		targetWorkspaceID,
	)
	if sessionID := strings.TrimSpace(agentSessionID); sessionID != "" {
		endpointURL += "?agentSessionId=" + url.QueryEscape(sessionID)
	}
	payload, err := s.fetchRuntimeAssetsResponse(ctx, endpointURL, effectiveToken)
	if err != nil {
		return projectRuntimeAssets{}, err
	}

	envVars := make([]bootstrap.ProjectRuntimeEnvVar, 0, len(payload.EnvVars))
	for _, item := range payload.EnvVars {
		envVars = append(envVars, bootstrap.ProjectRuntimeEnvVar{
			Key:      item.Key,
			Value:    item.Value,
			IsSecret: item.IsSecret,
		})
	}

	files := make([]bootstrap.ProjectRuntimeFile, 0, len(payload.Files))
	for _, item := range payload.Files {
		files = append(files, bootstrap.ProjectRuntimeFile{
			Path:     item.Path,
			Content:  item.Content,
			IsSecret: item.IsSecret,
		})
	}

	return projectRuntimeAssets{
		NetworkAudit:        payload.NetworkAudit,
		NetworkAuditMaxRows: payload.NetworkAuditMaxRows,
		EnvVars:             envVars,
		Files:               files,
	}, nil
}

func (s *Server) runtimeAssetsProviderForWorkspaceSession(workspaceID, sessionID string) acp.RuntimeAssetsProvider {
	return func(ctx context.Context) (acp.RuntimeAssets, error) {
		assets, err := s.fetchProjectRuntimeAssetsForWorkspace(ctx, workspaceID, "", sessionID)
		if err != nil {
			return acp.RuntimeAssets{}, err
		}

		envVars := make([]acp.RuntimeEnvVar, 0, len(assets.EnvVars))
		for _, item := range assets.EnvVars {
			envVars = append(envVars, acp.RuntimeEnvVar{
				Key:      item.Key,
				Value:    item.Value,
				IsSecret: item.IsSecret,
			})
		}
		files := make([]acp.RuntimeFile, 0, len(assets.Files))
		for _, item := range assets.Files {
			files = append(files, acp.RuntimeFile{
				Path:     item.Path,
				Content:  item.Content,
				IsSecret: item.IsSecret,
			})
		}
		return acp.RuntimeAssets{
			EnvVars: envVars, Files: files,
			NetworkAudit: assets.NetworkAudit, NetworkAuditMaxRows: assets.NetworkAuditMaxRows,
		}, nil
	}
}
