package server

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"os/exec"
	"time"

	"github.com/workspace/vm-agent/internal/childenv"
	"github.com/workspace/vm-agent/internal/diagredact"
	"github.com/workspace/vm-agent/internal/persistence"
	"github.com/workspace/vm-agent/internal/secretexec"
)

// What exec_with_secrets jobs and approved commands share: how a request is
// read, how long a job lives, how it runs in the session's container, and how
// its output is redacted.

// sessionExecTarget is the container, user and directory a session's commands
// run in, as resolveSecretExecContext reports them.
type sessionExecTarget struct{ ContainerID, User, Cwd string }

var errTrailingJSON = errors.New("request must contain one JSON object")

// decodeOneJSON accepts exactly one JSON object with no unknown field.
func decodeOneJSON(reader io.Reader, into any) error {
	dec := json.NewDecoder(reader)
	dec.DisallowUnknownFields()
	if err := dec.Decode(into); err != nil {
		return err
	}
	var extra any
	if err := dec.Decode(&extra); err != io.EOF {
		return errTrailingJSON
	}
	return nil
}

// leaseSessionJobLocked gives an accepted job its own bounded lifetime, never
// the request's, and counts it as session work until release is called. It
// reports false when the session stopped first. The caller holds sessionHostMu:
// an explicit stop removes the host and then cancels every job already leased.
func (s *Server) leaseSessionJobLocked(workspaceID, sessionID, jobID string, timeout time.Duration) (ctx context.Context, cancel context.CancelFunc, release func(), ok bool) {
	ctx, cancel = context.WithTimeout(context.Background(), timeout)
	deadline, _ := ctx.Deadline()
	owner := s.sessionHosts[workspaceID+":"+sessionID]
	if owner != nil && owner.TrackSecretExecution(jobID, deadline, cancel) {
		return ctx, cancel, func() { owner.EndSecretExecution(jobID) }, true
	}
	if s.secretExecContextResolver == nil {
		cancel()
		return nil, nil, nil, false
	}
	// The test resolver has no SessionHost to count the job against.
	return ctx, cancel, func() { /* nothing was tracked */ }, true
}

// execInSession runs one process in the session's container, or directly on an
// Instant host, which has none.
func (s *Server) execInSession(ctx context.Context, workspaceID string, target sessionExecTarget, input secretexec.Input) secretexec.Result {
	input.GracePeriod = time.Duration(secretExecLimit("SECRET_EXEC_GRACE_MS", defaultSecretExecGraceMs)) * time.Millisecond
	input.TransportGracePeriod = time.Duration(secretExecLimit("SECRET_EXEC_TRANSPORT_GRACE_MS", defaultSecretExecTransportGraceMs)) * time.Millisecond
	args := secretexec.SupervisorArgs(input.GracePeriod)
	var cmd *exec.Cmd
	if target.ContainerID == "" {
		cmd = exec.Command(args[0], args[1:]...)
		cmd.Dir = target.Cwd
		inherited := s.secretExecBaseEnv
		if inherited == nil {
			inherited = childenv.Environ()
		}
		cmd.Env = standaloneWorkspaceExecEnv(workspaceID, inherited, nil)
	} else {
		dockerArgs := []string{"exec", "-i"}
		if target.User != "" {
			dockerArgs = append(dockerArgs, "-u", target.User)
		}
		dockerArgs = append(dockerArgs, "-w", target.Cwd, target.ContainerID)
		dockerArgs = append(dockerArgs, args...)
		cmd = exec.Command(dockerBinaryPath, dockerArgs...)
	}
	return secretexec.Run(ctx, cmd, input)
}

// redactSessionOutput masks text that looks like a credential, once the runner
// has replaced the exact values the job was given. It reports whether it did.
func redactSessionOutput(result *secretexec.Result) bool {
	var maskedOut, maskedErr bool
	result.Stdout, maskedOut = redactCredentialText(result.Stdout)
	result.Stderr, maskedErr = redactCredentialText(result.Stderr)
	return maskedOut || maskedErr
}

func redactCredentialText(text string) (string, bool) {
	named, masked := persistence.RedactCommandOutput(text)
	shaped := diagredact.Shapes(named)
	return shaped, masked || shaped != named
}

// awaitSessionJobs waits for cancelled jobs to end, or for ctx.
func awaitSessionJobs(ctx context.Context, jobs []<-chan struct{}) {
	for _, done := range jobs {
		select {
		case <-done:
		case <-ctx.Done():
			return
		}
	}
}
