package server

import (
	"context"
	"encoding/json"
	"os/exec"
	"strings"
	"time"

	"github.com/workspace/vm-agent/internal/diagredact"
	"github.com/workspace/vm-agent/internal/persistence"
	"github.com/workspace/vm-agent/internal/secretexec"
)

func (s *Server) runApprovedCommand(ctx context.Context, state *approvedCommandState, job approvedCommandJob, target approvedCommandContext) {
	defer close(state.Done)
	defer state.Cancel()
	defer state.ReleaseActivity()
	result := approvedCommandResult{RunID: job.RunID, Status: "failed", Reason: "git_unavailable"}
	// Every return delivers a finish even after chat/HTTP disconnect. The report
	// has its own bounded lifetime; it cannot inherit cancellation of the job.
	defer func() {
		if ctx.Err() == context.Canceled {
			result.Status, result.Reason = "cancelled", "cancelled"
		}
		if ctx.Err() == context.DeadlineExceeded {
			result.Status, result.Reason = "timed_out", "timed_out"
		}
		s.completeApprovedCommand(state, result)
	}()
	sha, reason := s.prepareApprovedCommand(ctx, job, target)
	if sha != "" {
		result.CommitSHA = &sha
	}
	if reason != "" {
		result.Reason = reason
		return
	}
	if !s.approvedCommandContextCurrent(ctx, state.Snapshot, job, target) {
		result.Reason = "denied"
		return
	}
	if _, reason = s.approvedCommandGit(ctx, target, &sha); reason != "" {
		result.Reason = reason
		return
	}
	env, reason := s.approvedLaunchEnvironment(ctx, state.Snapshot, job, target, sha)
	if reason != "" {
		result.Reason = reason
		return
	}
	keyed := job.Command.SecretName != ""
	execution := s.execApprovedCommand(ctx, target, job.Command.Argv, env, keyed, secretExecLimit("APPROVED_COMMAND_OUTPUT_BYTES", defaultSecretExecOutputBytes)/2)
	// Drop references as soon as the process exits; never put the environment in
	// a job record, diagnostic or callback.
	delete(env, "SAM_COMMAND_SECRET")
	_, reason = s.approvedCommandGit(ctx, target, &sha)
	if reason != "" {
		result.Reason = reason
		return
	}
	if !keyed {
		result.Output = persistence.RedactJobOutput(diagredact.Text(execution.Stdout + execution.Stderr))
	}
	if execution.ExitCode != 0 {
		result.Reason = "command_failed"
		return
	}
	if !s.approvedCommandContextCurrent(ctx, state.Snapshot, job, target) {
		result.Reason = "denied"
		return
	}
	result.Status, result.Reason = "passed", "completed"
}

func (s *Server) approvedCommandContextCurrent(ctx context.Context, snapshot approvedCommandSnapshot, job approvedCommandJob, target approvedCommandContext) bool {
	claims, ok := decodeCallbackTokenClaims(s.approvedCommandToken(snapshot.WorkspaceID))
	if !ok || claims.CallbackGeneration != snapshot.Generation || claims.Workspace != snapshot.WorkspaceID {
		return false
	}
	container, user, cwd, err := s.resolveSecretExecContext(ctx, snapshot.WorkspaceID, job.SessionID)
	if err != nil || container != target.ContainerID || user != target.User || cwd != target.Cwd {
		return false
	}
	s.sessionHostMu.Lock()
	matches := s.approvedCommandTaskMatchesLocked(snapshot.WorkspaceID, job)
	s.sessionHostMu.Unlock()
	if !matches {
		return false
	}
	s.workspaceMu.RLock()
	defer s.workspaceMu.RUnlock()
	runtime := s.workspaces[snapshot.WorkspaceID]
	return runtime != nil && runtime.ProjectID == job.ProjectID && (runtime.Status == "running" || runtime.Status == "recovery")
}
func (s *Server) execApprovedCommand(ctx context.Context, target approvedCommandContext, argv []string, env map[string]string, discard bool, outputLimit int) secretexec.Result {
	grace := time.Duration(secretExecLimit("SECRET_EXEC_GRACE_MS", defaultSecretExecGraceMs)) * time.Millisecond
	args := secretexec.ApprovedSupervisorArgs(grace, discard)
	var cmd *exec.Cmd
	if target.ContainerID == "" {
		// This path is used only by the explicit integration-test runtime seam.
		cmd = exec.Command(args[0], args[1:]...)
		cmd.Dir = target.Cwd
		cmd.Env = s.secretExecBaseEnv
	} else {
		dockerArgs := []string{"exec", "-i"}
		if target.User != "" {
			dockerArgs = append(dockerArgs, "-u", target.User)
		}
		dockerArgs = append(dockerArgs, "-w", target.Cwd, target.ContainerID)
		dockerArgs = append(dockerArgs, args...)
		cmd = exec.Command(dockerBinaryPath, dockerArgs...)
	}
	return secretexec.Run(ctx, cmd, secretexec.Input{Argv: argv, Env: env, DiscardOutput: discard, TailOutput: true, OutputLimit: outputLimit, GracePeriod: grace, TransportGracePeriod: time.Duration(secretExecLimit("SECRET_EXEC_TRANSPORT_GRACE_MS", defaultSecretExecTransportGraceMs)) * time.Millisecond})
}

// A checkout is verified by Git inside the same container/user/cwd as the
// command. Disable optional caches and ignore-submodule overrides; report no
// filenames or Git stderr. Untracked ignored files are intentionally outside v1.
func (s *Server) approvedCommandGit(ctx context.Context, target approvedCommandContext, expected *string) (string, string) {
	git := func(args ...string) secretexec.Result {
		argv := []string{"git", "--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false"}
		// Git evidence is independent of the user-facing log limit. HEAD may
		// contain 64 hex digits and a trailing newline.
		const evidenceBytes = 128
		return s.execApprovedCommand(ctx, target, append(argv, args...), nil, false, evidenceBytes)
	}
	const revParse = "rev-parse"
	prefix := git(revParse, "--show-prefix")
	if prefix.ExitCode != 0 || prefix.Truncated || strings.TrimSpace(prefix.Stdout) != "" {
		return "", "git_unavailable"
	}
	head := git(revParse, "--verify", "HEAD^{commit}")
	sha := strings.TrimSpace(head.Stdout)
	if head.ExitCode != 0 || head.Truncated || !approvedSHA.MatchString(sha) {
		return "", "git_unavailable"
	}
	if expected != nil && sha != *expected {
		return sha, "changed"
	}
	// Git's normal status deliberately trusts assume-unchanged/skip-worktree
	// index bits. Refuse those unverifiable entries rather than treating hidden
	// unstaged edits as clean. Stream the full index; retain no filenames.
	flags := s.execApprovedCommand(ctx, target, []string{"bash", "--noprofile", "--norc", "-c", `set -o pipefail
 git --no-optional-locks -c core.fsmonitor=false ls-files -v -z | (
  while IFS= read -r -d '' entry; do
   case "${entry:0:1}" in [a-zS]) exit 1 ;; esac
  done
 )`}, nil, true, 0)
	if flags.ExitCode != 0 {
		return sha, "git_unavailable"
	}
	status := git("status", "--porcelain=v1", "-z", "--untracked-files=normal", "--ignore-submodules=none")
	if status.ExitCode != 0 {
		return sha, "git_unavailable"
	}
	if status.Stdout != "" {
		return sha, "dirty"
	}
	after := git(revParse, "--verify", "HEAD^{commit}")
	if after.ExitCode != 0 || after.Truncated {
		return sha, "git_unavailable"
	}
	if strings.TrimSpace(after.Stdout) != sha {
		return sha, "changed"
	}
	return sha, ""
}
func (s *Server) completeApprovedCommand(state *approvedCommandState, result approvedCommandResult) {
	s.approvedCommandsMu.Lock()
	state.Snapshot.Result = result
	snapshot := state.Snapshot
	s.persistApprovedCommand(snapshot)
	s.approvedCommandsMu.Unlock()
	snapshot = s.finishApprovedCommand(context.Background(), snapshot)
	s.approvedCommandsMu.Lock()
	state.Snapshot = snapshot
	if s.persistApprovedCommand(snapshot) {
		delete(s.approvedCommands, result.RunID)
	}
	s.approvedCommandsMu.Unlock()
}
func (s *Server) persistApprovedCommand(snapshot approvedCommandSnapshot) bool {
	raw, err := json.Marshal(snapshot)
	if err != nil || s.store == nil {
		return false
	}
	return s.store.CompleteJob(snapshot.Result.RunID, snapshot.Result.Status, snapshot.Fingerprint, "", string(raw)) == nil
}

func (s *Server) prepareApprovedCommand(ctx context.Context, job approvedCommandJob, target approvedCommandContext) (string, string) {
	sha, reason := s.approvedCommandGit(ctx, target, job.ExpectedSHA)
	if reason != "" {
		return "", reason
	}
	if len(job.Command.SetupArgv) == 0 {
		return sha, ""
	}
	setup := s.execApprovedCommand(ctx, target, job.Command.SetupArgv, nil, true, 0)
	_, reason = s.approvedCommandGit(ctx, target, &sha)
	if setup.ExitCode != 0 {
		return sha, "setup_failed"
	}
	return sha, reason
}

func (s *Server) approvedLaunchEnvironment(ctx context.Context, snapshot approvedCommandSnapshot, job approvedCommandJob, target approvedCommandContext, sha string) (map[string]string, string) {
	launch, ok := s.authorizeApprovedCommand(ctx, snapshot, approvedCommandAuthorization{job.SessionID, job.RevisionID, sha})
	if !ok {
		return nil, "denied"
	}
	keyed := job.Command.SecretName != ""
	if keyed != (launch.Secret != nil) {
		return nil, "denied"
	}
	// The authorize round trip can race an edit, rotation or cancellation. Check
	// again before handing a key to any child. No caller assertion earns evidence.
	if ctx.Err() != nil || !s.approvedCommandContextCurrent(ctx, snapshot, job, target) {
		return nil, "denied"
	}
	if _, reason := s.approvedCommandGit(ctx, target, &sha); reason != "" {
		return nil, reason
	}
	if ctx.Err() != nil || !s.approvedCommandContextCurrent(ctx, snapshot, job, target) {
		return nil, "denied"
	}
	env := map[string]string{}
	if keyed {
		if strings.ContainsRune(*launch.Secret, 0) {
			return nil, "denied"
		}
		env["SAM_COMMAND_SECRET"] = *launch.Secret
	}
	return env, ""
}
