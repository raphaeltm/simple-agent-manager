package server

import (
	"context"
	"strings"
)

// Standalone snapshot work belongs to the vm-agent, not an ACP shell. Reuse the
// workspace command builder so Git's credential helper gets trusted launch
// identity and never inherits another shell's workspace or stale tokens.
// The unscoped wrappers remain available for local repository tests and callers
// without a standalone runtime.
func (s *Server) standaloneSnapshotGit(workDir string) snapshotGitCommand {
	if !s.isStandaloneWorkspaceExec() {
		return standaloneSnapshotGit(workDir)
	}
	input := s.standaloneSnapshotGitWithInput(workDir)
	return func(ctx context.Context, env []string, args ...string) (string, error) {
		output, err := input(ctx, env, nil, args...)
		return strings.TrimSpace(output), err
	}
}

func (s *Server) standaloneSnapshotGitWithInput(workDir string) snapshotGitInputCommand {
	if !s.isStandaloneWorkspaceExec() {
		return standaloneSnapshotGitWithInput(workDir)
	}
	return s.containerSnapshotGitWithInput(&containerSnapshotTarget{workDir: workDir})
}
