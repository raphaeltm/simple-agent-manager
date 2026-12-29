package machine

// The hardened runtime (tasks/active/2026-12-28-own-mac-hardened-runtime.md). On a Mac each chat's
// workspace agent runs as the chat's own account and holds its workspace's credentials. macOS
// protects such a program when it is signed with Apple's hardened runtime and no entitlements, so
// this service signs its binary that way when it is installed or updated (hardenBinary), again at
// each start if it is not (hardenInstalled), and refuses to start a chat's agent from a file signed
// otherwise (checkHardenedFile in accountLauncher.Start). The agent also checks its own process at
// start (childenv.HardenProcess).

import (
	"context"
	"debug/macho"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	// codesignPath is Apple's signing tool, part of every macOS.
	codesignPath = "/usr/bin/codesign"
	// hardenTimeout bounds signing the binary, which takes well under a second.
	hardenTimeout = 2 * time.Minute

	loadCodeSignature   = 0x1d       // LC_CODE_SIGNATURE
	blobSuper           = 0xfade0cc0 // CSMAGIC_EMBEDDED_SIGNATURE
	blobCodeDirectory   = 0xfade0c02 // CSMAGIC_CODEDIRECTORY
	slotCodeDirectory   = 0          // CSSLOT_CODEDIRECTORY
	slotEntitlements    = 5          // CSSLOT_ENTITLEMENTS
	slotDEREntitlements = 7          // CSSLOT_DER_ENTITLEMENTS
	csRuntime           = 0x10000    // CS_RUNTIME
	// maxSignature bounds what is read of a signature; SAM's is a few hundred kilobytes.
	maxSignature = 16 << 20
)

var errNotHardened = errors.New("SAM's program is not signed with the hardened runtime")

// codeSignature is what checkHardenedFile needs of a program's embedded signature.
type codeSignature struct {
	flags        uint32
	entitlements bool
}

// readCodeSignature reads the flags of a Mach-O program's code directory, and whether the signature
// carries entitlements.
func readCodeSignature(path string) (codeSignature, error) {
	f, err := macho.Open(path)
	if err != nil {
		return codeSignature{}, fmt.Errorf("not a program for this Mac: %w", err)
	}
	defer f.Close()
	for _, load := range f.Loads {
		raw := load.Raw()
		if len(raw) < 16 || f.ByteOrder.Uint32(raw) != loadCodeSignature {
			continue
		}
		offset, size := f.ByteOrder.Uint32(raw[8:]), f.ByteOrder.Uint32(raw[12:])
		if size > maxSignature {
			return codeSignature{}, errors.New("its signature is too large")
		}
		file, err := os.Open(path)
		if err != nil {
			return codeSignature{}, err
		}
		defer file.Close()
		blob := make([]byte, size)
		if n, err := file.ReadAt(blob, int64(offset)); n != len(blob) {
			return codeSignature{}, fmt.Errorf("its signature cannot be read: %w", errors.Join(err, io.ErrUnexpectedEOF))
		}
		return parseSignature(blob)
	}
	return codeSignature{}, errors.New("it is not signed")
}

// parseSignature reads an embedded signature: a super blob that indexes the code directory and the
// other parts. All of it is big-endian.
func parseSignature(blob []byte) (codeSignature, error) {
	be := binary.BigEndian
	if len(blob) < 12 || be.Uint32(blob) != blobSuper {
		return codeSignature{}, errors.New("its signature is malformed")
	}
	count := be.Uint32(blob[8:])
	if uint64(count)*8+12 > uint64(len(blob)) {
		return codeSignature{}, errors.New("its signature is malformed")
	}
	var sig codeSignature
	found := false
	for i := range count {
		entry := blob[12+8*i:]
		kind, at := be.Uint32(entry), be.Uint32(entry[4:])
		switch kind {
		case slotEntitlements, slotDEREntitlements:
			sig.entitlements = true
		case slotCodeDirectory:
			if uint64(at)+16 > uint64(len(blob)) || be.Uint32(blob[at:]) != blobCodeDirectory {
				return codeSignature{}, errors.New("its code directory is malformed")
			}
			sig.flags, found = be.Uint32(blob[at+12:]), true
		}
	}
	if !found {
		return codeSignature{}, errors.New("its signature has no code directory")
	}
	return sig, nil
}

// checkHardenedFile refuses a program not signed with the hardened runtime, or signed with
// entitlements, which can relax it.
func checkHardenedFile(path string) error {
	sig, err := readCodeSignature(path)
	switch {
	case err != nil:
		return fmt.Errorf("%w: %w", errNotHardened, err)
	case sig.flags&csRuntime == 0:
		return fmt.Errorf("%w: its signature flags are %#x", errNotHardened, sig.flags)
	case sig.entitlements:
		return fmt.Errorf("%w: its signature carries entitlements", errNotHardened)
	}
	return nil
}

// hardenBinary signs a program on a Mac ad hoc with the hardened runtime, in place, and checks the
// result. Elsewhere it does nothing: on Linux each chat's agent runs in a container of its own.
func hardenBinary(ctx context.Context, path string) error {
	if runtime.GOOS != "darwin" {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, hardenTimeout)
	defer cancel()
	if err := command(ctx, codesignPath, "--force", "--sign", "-", "--options", "runtime", path); err != nil {
		return fmt.Errorf("%w: signing failed: %w", errNotHardened, err)
	}
	if err := command(ctx, codesignPath, "--verify", "--strict", path); err != nil {
		return fmt.Errorf("%w: the new signature does not verify: %w", errNotHardened, err)
	}
	if err := checkHardenedFile(path); err != nil {
		return err
	}
	return syncFile(path) // codesign rewrote it; it must survive a power cut before it is put in place
}

func syncFile(path string) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	return errors.Join(f.Sync(), f.Close())
}

// hardening serializes hardenInstalled: the service's start and chat starts share its copy's path.
var hardening sync.Mutex

// signInstalled is how a chat start signs the installed program again; tests replace it, since
// signing is a no-op off a Mac.
var signInstalled = hardenInstalled

// ensureHardened checks the program a chat's agent is about to start from. When it is not signed so,
// it signs the installed program again before it gives up: a signing that failed at the service's
// start is otherwise not tried again until the service restarts.
func ensureHardened(ctx context.Context, layout Layout, path string) error {
	err := checkHardenedFile(path)
	if err == nil || path != layout.Binary() {
		return err
	}
	if signErr := signInstalled(ctx, layout); signErr != nil {
		return fmt.Errorf("%w; signing it again failed: %w", err, signErr)
	}
	return checkHardenedFile(path)
}

// hardenInstalled signs the installed program at the service's start when it is not signed so yet:
// a service from before this change installed it, or an update was undone. It signs a copy and puts
// that in place, so the running service and its chats keep the file they started from.
func hardenInstalled(ctx context.Context, layout Layout) error {
	if runtime.GOOS != "darwin" {
		return nil
	}
	hardening.Lock()
	defer hardening.Unlock()
	if checkHardenedFile(layout.Binary()) == nil {
		return nil
	}
	copyPath := layout.Binary() + ".hardening"
	defer os.Remove(copyPath)
	original, err := os.ReadFile(layout.Binary())
	if err != nil {
		return err
	}
	if err := os.WriteFile(copyPath, original, 0o755); err != nil {
		return err
	}
	if err := hardenBinary(ctx, copyPath); err != nil {
		return err
	}
	if err := os.Rename(copyPath, layout.Binary()); err != nil {
		return err
	}
	slog.Info("machine: SAM's program is now signed with the hardened runtime", "path", layout.Binary())
	return nil
}

// A chat's agent that does not start without the hardened runtime logs agentRefusalMsg with an error
// that begins with agentRefusalPrefix (main and protectControlPlaneCredentials in the agent's main
// package), as JSON or as text depending on its log format.
const (
	agentRefusalMsg    = "Failed to start"
	agentRefusalPrefix = "refusing to start: "
)

// logSize is where a slot's log ends before its agent starts, so that only that start's lines count.
func logSize(path string) int64 {
	info, err := os.Stat(path)
	if err != nil {
		return 0
	}
	return info.Size()
}

// agentRefusal returns the error with which a chat's agent, in its log after from, said it does not
// start, or "". It is the reason the service records for the chat instead of a timeout. Only the
// agent's own record counts: a line its coding agent printed is logged under another message.
func agentRefusal(path string, from int64) string {
	f, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer f.Close()
	text, err := io.ReadAll(io.NewSectionReader(f, from, 64<<10))
	if err != nil && !errors.Is(err, io.EOF) {
		return ""
	}
	for _, line := range strings.Split(string(text), "\n") {
		if reason := refusalIn(strings.TrimSpace(line)); reason != "" {
			return tail(reason, 400)
		}
	}
	return ""
}

func refusalIn(line string) string {
	var record struct {
		Msg   string `json:"msg"`
		Error string `json:"error"`
	}
	if json.Unmarshal([]byte(line), &record) == nil {
		if record.Msg == agentRefusalMsg && strings.HasPrefix(record.Error, agentRefusalPrefix) {
			return record.Error
		}
		return ""
	}
	at := strings.Index(line, ` msg="`+agentRefusalMsg+`" `)
	if at < 0 {
		return ""
	}
	rest := line[at:]
	e := strings.Index(rest, " error=")
	if e < 0 {
		return ""
	}
	value, err := strconv.QuotedPrefix(rest[e+len(" error="):])
	if err != nil {
		return ""
	}
	reason, err := strconv.Unquote(value)
	if err != nil || !strings.HasPrefix(reason, agentRefusalPrefix) {
		return ""
	}
	return reason
}
