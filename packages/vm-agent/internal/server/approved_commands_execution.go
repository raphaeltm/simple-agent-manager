package server

import (
	"context"
	"encoding/json"
	"strings"
	"unicode/utf8"

	"github.com/workspace/vm-agent/internal/diagredact"
	"github.com/workspace/vm-agent/internal/secretexec"
)

func (s *Server) runApprovedCommand(ctx context.Context, state *approvedCommandState, job approvedCommandJob, target sessionExecTarget) {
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
	sha, reason := s.prepareApprovedCommand(ctx, state.Snapshot.WorkspaceID, job, target)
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
	if _, reason = s.approvedCommandGit(ctx, state.Snapshot.WorkspaceID, target, &sha); reason != "" {
		result.Reason = reason
		return
	}
	secret, reason := s.approvedLaunchSecret(ctx, state.Snapshot, job, target, sha)
	if reason != "" {
		result.Reason = reason
		return
	}
	execution := s.execApprovedArgv(ctx, state.Snapshot.WorkspaceID, target, job, secret)
	// Recorded before the checkout is checked again, so a run that fails, times
	// out or changes files still shows what it printed.
	result.recordOutput(execution)
	if _, reason = s.approvedCommandGit(ctx, state.Snapshot.WorkspaceID, target, &sha); reason != "" {
		result.Reason = reason
		return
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

func (s *Server) approvedCommandContextCurrent(ctx context.Context, snapshot approvedCommandSnapshot, job approvedCommandJob, target sessionExecTarget) bool {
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

// execApprovedArgv runs the approved argv with only its reserved key added. The
// key goes to the runner as a secret, never into a record, log or callback.
func (s *Server) execApprovedArgv(ctx context.Context, workspaceID string, target sessionExecTarget, job approvedCommandJob, secret string) secretexec.Result {
	input := secretexec.Input{
		Argv: job.Command.Argv, TailOutput: true,
		OutputLimit: approvedOutputLimit() + approvedOutputContext,
	}
	if secret != "" {
		input.Env = map[string]string{secretexec.CommandSecretEnv: secret}
		input.Secrets = []string{secret}
	}
	return s.execInSession(ctx, workspaceID, target, input)
}

// approvedOutputLimit is how much of each stream a result keeps.
func approvedOutputLimit() int {
	return secretExecLimit("APPROVED_COMMAND_OUTPUT_BYTES", defaultApprovedOutputBytes) / 2
}

func (r *approvedCommandResult) recordOutput(execution secretexec.Result) {
	r.Redacted, r.Truncated = execution.Redacted, execution.Truncated
	for _, raw := range []string{execution.Stdout, execution.Stderr} {
		tail, masked, cut := approvedOutputTail(raw)
		if r.Output != "" && tail != "" && !strings.HasSuffix(r.Output, "\n") {
			// Two partial values must not join up into one across the streams.
			r.Output += "\n"
		}
		r.Output += tail
		r.PatternRedacted, r.Truncated = r.PatternRedacted || masked, r.Truncated || cut
	}
}

// approvedOutputTail masks a whole stream and then keeps its end: text before the
// cut, such as "Bearer ", is what identifies a credential after it.
func approvedOutputTail(raw string) (tail string, masked, cut bool) {
	text, masked := maskApprovedOutput(raw)
	start := len(text) - approvedOutputLimit()
	if len(raw) >= approvedOutputLimit()+approvedOutputContext {
		// The runner cut this stream, so its context may start inside a credential
		// that nothing names. Drop all that the context became, however short.
		context, _ := maskApprovedOutput(raw[:approvedOutputContext])
		start = max(start, commonPrefix(context, text))
	}
	if start <= 0 {
		return text, masked, false
	}
	return trimPartialRune(text[start:]), masked, true
}

// maskApprovedOutput goes further than exec_with_secrets: SAM keeps this output
// and project members read it, so it also masks what follows a word such as "password".
func maskApprovedOutput(raw string) (string, bool) {
	shared, masked := redactCredentialText(raw)
	text := diagredact.Text(shared)
	return text, masked || text != shared
}

func commonPrefix(a, b string) int {
	n := 0
	for n < len(a) && n < len(b) && a[n] == b[n] {
		n++
	}
	return n
}

// trimPartialRune drops what a cut left of a character at the start of a tail.
func trimPartialRune(tail string) string {
	for i := 0; i < len(tail) && i < utf8.UTFMax; i++ {
		if utf8.RuneStart(tail[i]) {
			return tail[i:]
		}
	}
	return tail
}

// A checkout is verified by Git inside the same container/user/cwd as the
// command. Disable optional caches and ignore-submodule overrides; report no
// filenames or Git stderr. Untracked ignored files are intentionally outside v1.
func (s *Server) approvedCommandGit(ctx context.Context, workspaceID string, target sessionExecTarget, expected *string) (string, string) {
	git := func(args ...string) secretexec.Result {
		argv := []string{"git", "--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false"}
		// Git evidence is independent of the user-facing log limit. HEAD may
		// contain 64 hex digits and a trailing newline.
		const evidenceBytes = 128
		return s.execInSession(ctx, workspaceID, target, secretexec.Input{Argv: append(argv, args...), OutputLimit: evidenceBytes})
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
	flags := s.execInSession(ctx, workspaceID, target, secretexec.Input{Argv: []string{"bash", "--noprofile", "--norc", "-c", `set -o pipefail
 git --no-optional-locks -c core.fsmonitor=false ls-files -v -z | (
  while IFS= read -r -d '' entry; do
   case "${entry:0:1}" in [a-zS]) exit 1 ;; esac
  done
 )`}})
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
	return s.store.CompleteJobRedacted(snapshot.Result.RunID, snapshot.Result.Status, snapshot.Fingerprint, string(raw)) == nil
}

func (s *Server) prepareApprovedCommand(ctx context.Context, workspaceID string, job approvedCommandJob, target sessionExecTarget) (string, string) {
	sha, reason := s.approvedCommandGit(ctx, workspaceID, target, job.ExpectedSHA)
	if reason != "" {
		return "", reason
	}
	if len(job.Command.SetupArgv) == 0 {
		return sha, ""
	}
	// Setup output is never kept. Discard it in the container, so a server that
	// setup leaves running does not hold the job open.
	discard := []string{"bash", "--noprofile", "--norc", "-c", `exec "$@" >/dev/null 2>&1`, "sam-setup"}
	setup := s.execInSession(ctx, workspaceID, target, secretexec.Input{Argv: append(discard, job.Command.SetupArgv...)})
	_, reason = s.approvedCommandGit(ctx, workspaceID, target, &sha)
	if setup.ExitCode != 0 {
		return sha, "setup_failed"
	}
	return sha, reason
}

// approvedLaunchSecret asks the control plane for the go-ahead and returns the
// command's key, or "" for a command without one.
func (s *Server) approvedLaunchSecret(ctx context.Context, snapshot approvedCommandSnapshot, job approvedCommandJob, target sessionExecTarget, sha string) (string, string) {
	launch, ok := s.authorizeApprovedCommand(ctx, snapshot, approvedCommandAuthorization{job.SessionID, job.RevisionID, sha})
	if !ok {
		return "", "denied"
	}
	keyed := job.Command.SecretName != ""
	if keyed != (launch.Secret != nil) {
		return "", "denied"
	}
	// The authorize round trip can race an edit, rotation or cancellation. Check
	// again before handing a key to any child. No caller assertion earns evidence.
	if ctx.Err() != nil || !s.approvedCommandContextCurrent(ctx, snapshot, job, target) {
		return "", "denied"
	}
	if _, reason := s.approvedCommandGit(ctx, snapshot.WorkspaceID, target, &sha); reason != "" {
		return "", reason
	}
	if ctx.Err() != nil || !s.approvedCommandContextCurrent(ctx, snapshot, job, target) {
		return "", "denied"
	}
	if !keyed {
		return "", ""
	}
	if *launch.Secret == "" || strings.ContainsRune(*launch.Secret, 0) {
		return "", "denied"
	}
	return *launch.Secret, ""
}
