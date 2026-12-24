// Package secretexec executes a bounded job with private, literal stdin framing.
package secretexec

import (
	"bytes"
	"context"
	"fmt"
	"os/exec"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// SupervisorScript requires bash and setsid inside the current container. It
// never sources profiles. EOF/cancel on the private control pipe kills the
// command's container-side process group, rather than only the host docker CLI.
const SupervisorScript = `set +m
IFS= read -r -d '' count || exit 125
env_entries=()
for ((i=0;i<count;i++)); do
 IFS= read -r -d '' key || exit 125
 IFS= read -r -d '' value || exit 125
 env_entries+=("$key=$value")
done
IFS= read -r -d '' count || exit 125
argv=()
for ((i=0;i<count;i++)); do
 IFS= read -r -d '' value || exit 125
 argv+=("$value")
done
unset BASH_ENV ENV
test -x /usr/bin/setsid || exit 125
# Preserve the private stdin pipe explicitly: background jobs otherwise get /dev/null.
exec 3<&0
apply_env() {
 for item in "$@"; do unset "${item%%=*}" || return 125; done
 if (( $# > 0 )); then export "$@" || return 125; fi
}
( set -- "${argv[@]}"
  apply_env "${env_entries[@]}" || exit 125
  exec /usr/bin/setsid --wait /usr/bin/env -u BASH_ENV -u ENV "$@"
) </dev/null 3<&- &
child=$!
cleanup() { if kill -0 -- "-$child" 2>/dev/null; then kill -TERM -- "-$child" 2>/dev/null; /bin/sleep "$1"; kill -KILL -- "-$child" 2>/dev/null; fi; }
trap 'cleanup "$1"; exit 125' HUP INT TERM
(
 IFS= read -r signal <&3
 # EOF can race the child before setsid. Stop the direct child in that
 # window, then clean the group too if setsid won the race.
 if ! kill -0 -- "-$child" 2>/dev/null; then kill -KILL "$child" 2>/dev/null; fi
 cleanup "$1"
) 3<&3 &
watcher=$!
wait "$child"
code=$?
cleanup "$1"
kill "$watcher" 2>/dev/null
wait "$watcher" 2>/dev/null
exit "$code"
`

const DefaultGracePeriod = time.Second
const DefaultTransportGracePeriod = 2 * time.Second

type Input struct {
	Argv                 []string
	Env                  map[string]string
	Secrets              []string
	TailOutput           bool // keep the end of each stream instead of the start
	OutputLimit          int  // bytes kept per stream; 0 keeps nothing
	GracePeriod          time.Duration
	TransportGracePeriod time.Duration
}
type Result struct {
	Stdout    string `json:"stdout"`
	Stderr    string `json:"stderr"`
	ExitCode  int    `json:"exitCode"`
	TimedOut  bool   `json:"timedOut"`
	Redacted  bool   `json:"redacted"`
	Truncated bool   `json:"truncated"`
}

// Run owns cmd and stdin until exit. Cancellation is delivered to the in-container
// supervisor first; the host CLI is killed only after its cleanup budget expires.
func Run(ctx context.Context, cmd *exec.Cmd, input Input) Result {
	if ctx.Err() != nil {
		return Result{ExitCode: -1, TimedOut: ctx.Err() == context.DeadlineExceeded}
	}
	if input.GracePeriod <= 0 {
		input.GracePeriod = DefaultGracePeriod
	}
	if input.TransportGracePeriod <= 0 {
		input.TransportGracePeriod = DefaultTransportGracePeriod
	}
	out := NewRedactor(input.Secrets, input.OutputLimit)
	errOut := NewRedactor(input.Secrets, input.OutputLimit)
	out.tail, errOut.tail = input.TailOutput, input.TailOutput
	cmd.Stdout, cmd.Stderr = out, errOut
	// A process the command left behind may hold these pipes open. Stop waiting
	// for it once the command itself has exited.
	cmd.WaitDelay = input.TransportGracePeriod
	writer, pipeErr := cmd.StdinPipe()
	if pipeErr != nil {
		return Result{ExitCode: -1, Stderr: "Execution stdin unavailable"}
	}
	result := Result{ExitCode: -1}
	if err := cmd.Start(); err != nil {
		_ = writer.Close()
		_, _ = errOut.Write([]byte("Unable to start execution supervisor"))
		return finish(result, out, errOut)
	}
	feedDone := make(chan struct{})
	go func() { defer close(feedDone); _, _ = writer.Write(frame(input)) }()
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	var runErr error
	select {
	case runErr = <-done:
	case <-ctx.Done():
		result.TimedOut = ctx.Err() == context.DeadlineExceeded
		// Closing the pipe also interrupts a blocked frame write.
		_ = writer.Close()
		timer := time.NewTimer(input.GracePeriod + input.TransportGracePeriod)
		select {
		case runErr = <-done:
			if !timer.Stop() {
				<-timer.C
			}
		case <-timer.C:
			_ = cmd.Process.Kill()
			runErr = <-done
		}
	}
	_ = writer.Close()
	<-feedDone
	if cmd.ProcessState != nil {
		result.ExitCode = cmd.ProcessState.ExitCode()
	}
	if runErr != nil && result.ExitCode == -1 {
		_, _ = errOut.Write([]byte("Execution transport failed"))
	}
	return finish(result, out, errOut)
}
func frame(input Input) []byte {
	var b bytes.Buffer
	keys := make([]string, 0, len(input.Env))
	for key := range input.Env {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	field := func(v string) { b.WriteString(v); b.WriteByte(0) }
	field(strconv.Itoa(len(keys)))
	for _, key := range keys {
		field(key)
		field(input.Env[key])
	}
	field(strconv.Itoa(len(input.Argv)))
	for _, arg := range input.Argv {
		field(arg)
	}
	return b.Bytes()
}
func finish(result Result, out, errOut *Redactor) Result {
	var r1, r2, t1, t2 bool
	result.Stdout, r1, t1 = out.Finish()
	result.Stderr, r2, t2 = errOut.Finish()
	result.Redacted = r1 || r2
	result.Truncated = t1 || t2
	return result
}

// Redactor holds a suffix across writes so a secret split at a chunk boundary
// cannot escape. It continues consuming after the output cap without retaining it.
type Redactor struct {
	mu        sync.Mutex
	forms     [256][]string // by first byte, longest first
	pending   string
	output    strings.Builder
	overlap   int
	limit     int
	redacted  bool
	truncated bool
	tail      bool
	tailBytes []byte
	tailNext  int
}

// minSecretLine keeps short lines of a multi-line secret, such as "apiVersion: v1"
// in a kubeconfig, from masking ordinary output. Lines of key material are longer.
const minSecretLine = 20

// printedForms lists a secret with the forms a program prints without meaning to
// change it: without its surrounding whitespace, and one line at a time, as when
// each line gets a log prefix or another line ending.
func printedForms(secret string) []string {
	trimmed := strings.TrimSpace(secret)
	if trimmed == "" {
		if secret == "" {
			return nil
		}
		return []string{secret}
	}
	forms := []string{secret}
	if trimmed != secret {
		forms = append(forms, trimmed)
	}
	if lines := strings.Split(trimmed, "\n"); len(lines) > 1 {
		for _, line := range lines {
			if line = strings.TrimSpace(line); len(line) >= minSecretLine {
				forms = append(forms, line)
			}
		}
	}
	return forms
}

func NewRedactor(secrets []string, limit int) *Redactor {
	w := &Redactor{limit: limit}
	for _, secret := range secrets {
		for _, s := range printedForms(secret) {
			w.forms[s[0]] = append(w.forms[s[0]], s)
			if len(s) > w.overlap {
				w.overlap = len(s)
			}
		}
	}
	for _, forms := range w.forms {
		sort.Slice(forms, func(i, j int) bool { return len(forms[i]) > len(forms[j]) })
	}
	return w
}
func (w *Redactor) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.pending += string(p)
	w.drain(false)
	return len(p), nil
}
func (w *Redactor) drain(final bool) {
	for len(w.pending) > 0 {
		if !final && len(w.pending) < w.overlap {
			return
		}
		match := ""
		for _, s := range w.forms[w.pending[0]] {
			if strings.HasPrefix(w.pending, s) {
				match = s
				break
			}
		}
		if match != "" {
			w.append("[REDACTED]")
			w.redacted = true
			w.pending = w.pending[len(match):]
		} else {
			w.append(w.pending[:1])
			w.pending = w.pending[1:]
		}
	}
}
func (w *Redactor) append(s string) {
	if w.tail && w.limit > 0 {
		for i := 0; i < len(s); i++ {
			if len(w.tailBytes) < w.limit {
				w.tailBytes = append(w.tailBytes, s[i])
			} else {
				w.truncated = true
				w.tailBytes[w.tailNext] = s[i]
				w.tailNext = (w.tailNext + 1) % w.limit
			}
		}
		return
	}
	remaining := w.limit - w.output.Len()
	if remaining < len(s) {
		w.truncated = true
		if remaining > 0 {
			w.output.WriteString(s[:remaining])
		}
		return
	}
	w.output.WriteString(s)
}
func (w *Redactor) Finish() (string, bool, bool) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.drain(true)
	if w.tail {
		output := append([]byte(nil), w.tailBytes[w.tailNext:]...)
		output = append(output, w.tailBytes[:w.tailNext]...)
		return string(output), w.redacted, w.truncated
	}
	return w.output.String(), w.redacted, w.truncated
}

// CommandSecretEnv carries an approved command's key. It is reserved: only the
// private stdin frame may supply it.
const CommandSecretEnv = "SAM_COMMAND_SECRET"

// SupervisorArgs drops any inherited CommandSecretEnv before starting bash, so
// no job sees a value it was not given.
func SupervisorArgs(grace time.Duration) []string {
	return []string{"env", "-u", CommandSecretEnv, "-u", "BASH_ENV", "-u", "ENV", "bash", "--noprofile", "--norc", "-c", SupervisorScript, "sam-secret-exec", fmt.Sprintf("%.3f", grace.Seconds())}
}
