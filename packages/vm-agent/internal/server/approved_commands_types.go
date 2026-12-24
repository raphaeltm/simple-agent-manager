package server

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
)

// Wire types mirror packages/shared/src/approved-commands.ts. No caller-supplied
// environment, shell, cwd, evidence or secret value is accepted on management start.
type approvedCommandDefinition struct {
	Name       string   `json:"name"`
	Argv       []string `json:"argv"`
	SetupArgv  []string `json:"setupArgv,omitempty"`
	Requires   []string `json:"requires"`
	TimeoutMs  int      `json:"timeoutMs"`
	SecretName string   `json:"secretName,omitempty"`
}
type approvedCommandJob struct {
	RunID       string                    `json:"runId"`
	SessionID   string                    `json:"agentSessionId"`
	ProjectID   string                    `json:"projectId"`
	TaskID      string                    `json:"taskId"`
	UserID      string                    `json:"userId"`
	RevisionID  string                    `json:"revisionId"`
	Command     approvedCommandDefinition `json:"command"`
	ExpectedSHA *string                   `json:"expectedSha"`
}
type approvedCommandResult struct {
	RunID     string  `json:"runId"`
	Status    string  `json:"status"`
	CommitSHA *string `json:"commitSha"`
	Reason    string  `json:"reason"`
	// Output is the end of stdout, then of stderr, already redacted. The flags
	// mean what they mean in an exec_with_secrets result.
	Output          string `json:"output,omitempty"`
	Redacted        bool   `json:"redacted,omitempty"`
	PatternRedacted bool   `json:"patternRedacted,omitempty"`
	Truncated       bool   `json:"truncated,omitempty"`
}
type approvedCommandAuthorization struct {
	SessionID  string `json:"agentSessionId"`
	RevisionID string `json:"revisionId"`
	CommitSHA  string `json:"commitSha"`
}
type approvedCommandLaunch struct {
	Allowed bool    `json:"allowed"`
	Secret  *string `json:"secret,omitempty"`
}

// Snapshot contains only safe recovery/routing data. In particular neither the
// authorization response nor a callback JWT belongs here.
type approvedCommandSnapshot struct {
	Result         approvedCommandResult `json:"result"`
	WorkspaceID    string                `json:"workspaceId"`
	SessionID      string                `json:"agentSessionId"`
	Generation     string                `json:"generation"`
	Fingerprint    string                `json:"fingerprint"`
	FinishAttempts int                   `json:"finishAttempts"`
	FinishTerminal bool                  `json:"finishTerminal,omitempty"`
	FinishReported bool                  `json:"finishReported"`
}
type approvedCommandState struct {
	Snapshot        approvedCommandSnapshot // protected by approvedCommandsMu
	Cancel          context.CancelFunc
	Done            chan struct{}
	ReleaseActivity func()
}

const (
	approvedCommandKind              = "approved-command"
	defaultApprovedCallbackTimeoutMs = 10000
	// JSON can write one byte as six ("\u0000"), and the control plane accepts a
	// 256 KiB callback body by default.
	defaultApprovedOutputBytes = 32 << 10
	// approvedOutputContext is read ahead of the kept output for masking only.
	approvedOutputContext              = 4 << 10
	defaultApprovedCallbackRetryMs     = 5000
	defaultApprovedCallbackMaxAttempts = 3
	defaultApprovedRecoveryTimeoutMs   = 120000
	defaultApprovedRecoveryBatchSize   = 100
)

var approvedRunID = regexp.MustCompile(`^[0-7][0-9A-HJKMNP-TV-Z]{25}$`)
var approvedSHA = regexp.MustCompile(`^(?:[0-9a-f]{40}|[0-9a-f]{64})$`)
var approvedName = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$`)

func validateApprovedCommandJob(job approvedCommandJob) error {
	if !approvedRunID.MatchString(job.RunID) || job.SessionID == "" || job.ProjectID == "" || job.TaskID == "" || job.RevisionID == "" || job.UserID == "" {
		return fmt.Errorf("Invalid command identity")
	}
	if job.ExpectedSHA != nil && !approvedSHA.MatchString(*job.ExpectedSHA) {
		return fmt.Errorf("Invalid expected commit")
	}
	return validateApprovedDefinition(job.Command, job.ExpectedSHA != nil)
}

func validateApprovedDefinition(c approvedCommandDefinition, hasCommit bool) error {
	if !approvedName.MatchString(c.Name) || c.TimeoutMs < 1 || c.TimeoutMs > secretExecLimit("APPROVED_COMMAND_MAX_TIMEOUT_MS", defaultSecretExecMaxTimeoutMs) || len(c.Requires) > 32 {
		return fmt.Errorf("Invalid command definition or timeout")
	}
	if c.SecretName != "" && (!approvedName.MatchString(c.SecretName) || len(c.Requires) == 0 || !hasCommit) {
		return fmt.Errorf("Keyed command requires prerequisites and expected commit")
	}
	seen := map[string]bool{}
	for _, dep := range c.Requires {
		if !approvedName.MatchString(dep) || dep == c.Name || seen[dep] {
			return fmt.Errorf("Invalid command prerequisites")
		}
		seen[dep] = true
	}
	if len(c.Requires) > 0 && !hasCommit {
		return fmt.Errorf("Prerequisites require expected commit")
	}
	if err := validateApprovedArgv(c.Argv); err != nil {
		return err
	}
	if c.SetupArgv != nil {
		return validateApprovedArgv(c.SetupArgv)
	}
	return nil
}

func validateApprovedArgv(args []string) error {
	if len(args) < 1 || len(args) > 64 || strings.TrimSpace(args[0]) == "" || strings.HasPrefix(args[0], "-") || strings.Contains(args[0], "=") {
		return fmt.Errorf("Invalid command argv")
	}
	for _, arg := range args {
		if len(arg) > 4096 || strings.ContainsRune(arg, 0) {
			return fmt.Errorf("Invalid command argument")
		}
	}
	return nil
}
func approvedCommandFingerprint(job approvedCommandJob) string {
	raw, _ := json.Marshal(job)
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}
