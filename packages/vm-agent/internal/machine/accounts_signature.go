package machine

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"syscall"
)

// On a Mac a chat's agent runs as the chat's own user, so every other process of that user could
// read the agent's memory through its task port, and with it the slot secret. Refusing debuggers
// (childenv.HardenProcess) does not stop that: task_for_pid never looks at it. What does is the
// hardened runtime: macOS then gives the task port of a process signed with it, and without the
// get-task-allow entitlement, to no other process while System Integrity Protection is on. Whether
// the user's own developer settings would let debuggers in (DevToolsSecurity, the _developer group)
// then no longer matters.
//
// The agent is built on Linux, which cannot set the flag, so the machine's service signs it here.
// Updates are matched by the version the binary reports (`machine version`), never by its bytes, so
// signing it again changes nothing SAM checks.

// Tests replace these: a test's files are not root's, and Linux has no codesign.
var (
	codesignPath = "/usr/bin/codesign"
	csrutilPath  = "/usr/bin/csrutil"
	binaryLstat  = os.Lstat
	// signsAgent is whether update signs a new agent before it replaces the running one.
	signsAgent = runtime.GOOS == "darwin"
)

const (
	// csRuntime is the code directory flag of the hardened runtime (CS_RUNTIME in XNU's cs_blobs.h).
	csRuntime = 0x10000
	// sipEnabled is the whole of `csrutil status` when System Integrity Protection is fully on. A
	// custom configuration can leave debugging restrictions off, which is the very protection that
	// counts here, so anything else is taken as off.
	sipEnabled = "System Integrity Protection status: enabled."
)

// signAgentWithHardenedRuntime makes sure the agent binary carries the hardened runtime. It signs a
// copy, checks that the copy still runs and reports the same version, and puts it in place in one
// rename, so a slot's agent that runs the binary is never changed under it. The supervisor calls it
// before any slot starts, and update before a new agent replaces the running one, so the binary a
// slot starts from is signed whenever signing works. When it fails at start-up, slots still start
// and agentMemoryProtected tells the broker not to vouch for them; a new agent that cannot be signed
// is not installed.
func signAgentWithHardenedRuntime(ctx context.Context, binary string) error {
	if agentSignatureProtects(ctx, binary) == nil {
		return nil
	}
	version, err := output(ctx, binary, "machine", "version")
	if err != nil {
		return fmt.Errorf("the agent to sign does not run: %w", err)
	}
	next := binary + ".signing"
	defer os.Remove(next)
	if err := copyExecutable(binary, next); err != nil {
		return err
	}
	if err := command(ctx, codesignPath, "--force", "--sign", "-", "--options", "runtime", next); err != nil {
		return fmt.Errorf("sign the agent with the hardened runtime: %w", err)
	}
	if err := agentSignatureProtects(ctx, next); err != nil {
		return fmt.Errorf("the signed agent: %w", err)
	}
	if signed, err := output(ctx, next, "machine", "version"); err != nil || signed != version {
		return fmt.Errorf("the signed agent does not run as %s: %q, %v", version, signed, err)
	}
	return os.Rename(next, binary)
}

func copyExecutable(from, to string) error {
	in, err := os.Open(from)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(to, os.O_CREATE|os.O_TRUNC|os.O_WRONLY|syscall.O_NOFOLLOW, 0o755)
	if err != nil {
		return err
	}
	_, copyErr := io.Copy(out, in)
	return errors.Join(copyErr, out.Chmod(0o755), out.Close())
}

// agentMemoryProtected says why another process of a chat's user could read the memory of an
// agent started from binary, or nil when nothing could. Every check must pass, and one that cannot
// be made counts as failed: the answer decides whether SAM is told the slot secret is shielded.
func agentMemoryProtected(ctx context.Context, binary string) error {
	status, err := output(ctx, csrutilPath, "status")
	if err != nil {
		return fmt.Errorf("read System Integrity Protection: %w", err)
	}
	if err := checkSIP(status); err != nil {
		return err
	}
	if err := onlyRootCanChange(binary, binaryLstat); err != nil {
		return err
	}
	return agentSignatureProtects(ctx, binary)
}

// agentSignatureProtects checks that binary has a valid signature with the hardened runtime and
// no entitlements at all: get-task-allow gives the task port away, and others loosen the runtime.
func agentSignatureProtects(ctx context.Context, binary string) error {
	if err := command(ctx, codesignPath, "--verify", "--strict", binary); err != nil {
		return fmt.Errorf("the agent's signature: %w", err)
	}
	// codesign writes what it displays to standard error.
	details, err := exec.CommandContext(ctx, codesignPath, "--display", "--verbose=2", binary).CombinedOutput()
	if err != nil {
		return fmt.Errorf("read the agent's signature: %w", err)
	}
	if err := checkRuntimeFlag(string(details)); err != nil {
		return err
	}
	entitlements, err := output(ctx, codesignPath, "--display", "--entitlements", "-", "--xml", binary)
	if err != nil {
		return fmt.Errorf("read the agent's entitlements: %w", err)
	}
	return checkNoEntitlements(entitlements)
}

func checkSIP(status string) error {
	if strings.TrimSpace(status) != sipEnabled {
		return fmt.Errorf("System Integrity Protection is not fully on: %q", strings.TrimSpace(status))
	}
	return nil
}

var codeDirectoryFlags = regexp.MustCompile(`(?m)^CodeDirectory .*\bflags=0x([0-9a-fA-F]+)\(`)

func checkRuntimeFlag(details string) error {
	found := codeDirectoryFlags.FindStringSubmatch(details)
	if found == nil {
		return errors.New("the agent's signature shows no code directory flags")
	}
	flags, err := strconv.ParseUint(found[1], 16, 64)
	if err != nil {
		return fmt.Errorf("the agent's signature flags: %w", err)
	}
	if flags&csRuntime == 0 {
		return fmt.Errorf("the agent is not signed with the hardened runtime (flags 0x%x)", flags)
	}
	return nil
}

func checkNoEntitlements(xml string) error {
	if strings.Contains(xml, "<key>") {
		return errors.New("the agent's signature carries entitlements")
	}
	return nil
}

// onlyRootCanChange checks that path and every folder above it belong to root and that no group
// or other user may write to them: otherwise a chat's user could put another binary in its place.
// Links are followed first, and each real folder is checked.
func onlyRootCanChange(path string, lstat func(string) (os.FileInfo, error)) error {
	real, err := filepath.EvalSymlinks(path)
	if err != nil {
		return err
	}
	for at, first := real, true; ; at, first = filepath.Dir(at), false {
		info, err := lstat(at)
		if err != nil {
			return err
		}
		if first && !info.Mode().IsRegular() {
			return fmt.Errorf("%s is not a regular file", at)
		}
		if !first && !info.IsDir() {
			return fmt.Errorf("%s is not a folder", at)
		}
		stat, ok := info.Sys().(*syscall.Stat_t)
		if !ok || stat.Uid != 0 {
			return fmt.Errorf("%s does not belong to root", at)
		}
		if info.Mode().Perm()&0o022 != 0 {
			return fmt.Errorf("%s may be changed by users other than root (%s)", at, info.Mode().Perm())
		}
		if at == filepath.Dir(at) {
			return nil
		}
	}
}
