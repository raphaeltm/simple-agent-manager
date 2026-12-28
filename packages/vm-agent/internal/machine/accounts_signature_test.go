package machine

import (
	"context"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"testing"
	"time"
)

// What `codesign --display --verbose=2` writes for the binary as Go links it, and after the machine's
// service signed it.
const (
	linkerSigned = `Executable=/opt/sam/bin/vm-agent
Identifier=a.out
Format=Mach-O thin (arm64)
CodeDirectory v=20400 size=154013 flags=0x20002(adhoc,linker-signed) hashes=4810+0 location=embedded
Signature=adhoc
`
	runtimeSigned = `Executable=/opt/sam/bin/vm-agent
Identifier=a.out
Format=Mach-O thin (arm64)
CodeDirectory v=20500 size=154110 flags=0x10002(adhoc,runtime) hashes=4810+2 location=embedded
Signature=adhoc
`
)

func TestTheAgentCountsAsShieldedOnlyWithTheHardenedRuntime(t *testing.T) {
	if err := checkRuntimeFlag(runtimeSigned); err != nil {
		t.Errorf("the signed agent was refused: %v", err)
	}
	for name, details := range map[string]string{
		"as Go links it": linkerSigned,
		"no flags shown": "Executable=/opt/sam/bin/vm-agent\nSignature=adhoc\n",
		"nothing":        "",
		"unreadable":     "CodeDirectory v=20500 flags=0xZZ(runtime)\n",
	} {
		if err := checkRuntimeFlag(details); err == nil {
			t.Errorf("%s: counted as hardened", name)
		}
	}
}

func TestTheAgentCountsAsShieldedOnlyWithoutEntitlements(t *testing.T) {
	if err := checkNoEntitlements(""); err != nil {
		t.Errorf("no entitlements was refused: %v", err)
	}
	empty := `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict></dict></plist>`
	if err := checkNoEntitlements(empty); err != nil {
		t.Errorf("an empty list was refused: %v", err)
	}
	debuggable := `<plist version="1.0"><dict><key>com.apple.security.get-task-allow</key><true/></dict></plist>`
	if err := checkNoEntitlements(debuggable); err == nil {
		t.Error("get-task-allow was accepted")
	}
}

func TestTheAgentCountsAsShieldedOnlyWithFullSystemIntegrityProtection(t *testing.T) {
	if err := checkSIP("System Integrity Protection status: enabled.\n"); err != nil {
		t.Errorf("SIP on was refused: %v", err)
	}
	for _, status := range []string{
		"System Integrity Protection status: disabled.",
		// A custom configuration can turn off debugging restrictions, the part that counts here.
		"System Integrity Protection status: enabled (Custom Configuration).\n\nConfiguration:\n\tDebugging Restrictions: disabled",
		"",
	} {
		if err := checkSIP(status); err == nil {
			t.Errorf("%q counted as on", status)
		}
	}
}

type fakeInfo struct {
	mode fs.FileMode
	uid  uint32
}

func (f fakeInfo) Name() string       { return "" }
func (f fakeInfo) Size() int64        { return 0 }
func (f fakeInfo) Mode() fs.FileMode  { return f.mode }
func (f fakeInfo) ModTime() time.Time { return time.Time{} }
func (f fakeInfo) IsDir() bool        { return f.mode.IsDir() }
func (f fakeInfo) Sys() any           { return &syscall.Stat_t{Uid: f.uid} }

func TestTheAgentCountsAsShieldedOnlyWhenOnlyRootCanReplaceIt(t *testing.T) {
	dir := t.TempDir()
	binary := filepath.Join(dir, "bin", "vm-agent")
	if err := os.MkdirAll(filepath.Dir(binary), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(binary, []byte("agent"), 0o755); err != nil {
		t.Fatal(err)
	}
	real, err := filepath.EvalSymlinks(binary)
	if err != nil {
		t.Fatal(err)
	}
	// Root's: every real path up to / is root's and closed to others, unless a case changes one.
	tree := func(change string, info fakeInfo) func(string) (os.FileInfo, error) {
		return func(path string) (os.FileInfo, error) {
			if path == change {
				return info, nil
			}
			if path == real {
				return fakeInfo{mode: 0o755}, nil
			}
			return fakeInfo{mode: fs.ModeDir | 0o755}, nil
		}
	}
	if err := onlyRootCanChange(binary, tree("", fakeInfo{})); err != nil {
		t.Fatalf("a root-only path was refused: %v", err)
	}
	for name, c := range map[string]struct {
		path string
		info fakeInfo
	}{
		"the binary is a user's":          {real, fakeInfo{mode: 0o755, uid: 501}},
		"anyone may write the binary":     {real, fakeInfo{mode: 0o777}},
		"the group may write the binary":  {real, fakeInfo{mode: 0o775}},
		"the binary is a folder":          {real, fakeInfo{mode: fs.ModeDir | 0o755}},
		"its folder is a user's":          {filepath.Dir(real), fakeInfo{mode: fs.ModeDir | 0o755, uid: 501}},
		"the group may write a folder":    {filepath.Dir(filepath.Dir(real)), fakeInfo{mode: fs.ModeDir | 0o775}},
		"a folder above is not a folder":  {filepath.Dir(real), fakeInfo{mode: 0o755}},
		"anyone may write the top folder": {"/", fakeInfo{mode: fs.ModeDir | 0o777}},
	} {
		if err := onlyRootCanChange(binary, tree(c.path, c.info)); err == nil {
			t.Errorf("%s: counted as root-only", name)
		}
	}
	// The real one: a test's temporary folder is not root's.
	if os.Geteuid() != 0 {
		if err := onlyRootCanChange(binary, os.Lstat); err == nil || !strings.Contains(err.Error(), "root") {
			t.Errorf("a user's binary counted as root-only: %v", err)
		}
	}
}

// fakeMacTools stands in for codesign and csrutil. Signing appends a line to the binary, a shell
// script here, and the display shows the hardened runtime only for a binary that has it. Each
// setting is a file in the returned folder: sip (what csrutil prints), verify and sign ("ok" or
// not), signed-adds (what signing appends before its mark), entitlements.
func fakeMacTools(t *testing.T) (dir string, set func(name, value string)) {
	t.Helper()
	dir = t.TempDir()
	set = func(name, value string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(dir, name), []byte(value), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	codesign := `#!/bin/sh
dir=$(dirname "$0")
for last; do :; done
case "$1" in
--verify) [ "$(cat "$dir/verify")" = ok ] ;;
--force) [ "$(cat "$dir/sign")" = ok ] && cat "$dir/signed-adds" >> "$last" && echo '# signed' >> "$last" ;;
--display)
	if [ "$2" = "--verbose=2" ]; then
		if grep -qx '# signed' "$last"; then flags='0x10002(adhoc,runtime)'; else flags='0x20002(adhoc,linker-signed)'; fi
		echo "CodeDirectory v=20500 size=1 flags=$flags hashes=1+0 location=embedded" >&2
	else
		cat "$dir/entitlements"
	fi ;;
*) exit 1 ;;
esac
`
	for name, script := range map[string]string{"codesign": codesign, "csrutil": "#!/bin/sh\ncat \"$(dirname \"$0\")/sip\"\n"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	set("sip", sipEnabled+"\n")
	set("verify", "ok")
	set("sign", "ok")
	set("signed-adds", "")
	set("entitlements", "")
	savedCodesign, savedCsrutil, savedLstat := codesignPath, csrutilPath, binaryLstat
	t.Cleanup(func() { codesignPath, csrutilPath, binaryLstat = savedCodesign, savedCsrutil, savedLstat })
	codesignPath, csrutilPath = filepath.Join(dir, "codesign"), filepath.Join(dir, "csrutil")
	// The test's files are its user's; root's in every other respect.
	binaryLstat = func(path string) (os.FileInfo, error) {
		info, err := os.Lstat(path)
		if err != nil {
			return nil, err
		}
		return fakeInfo{mode: info.Mode() &^ 0o022}, nil
	}
	return dir, set
}

// agentScript is an agent binary that reports version when asked, as `machine version` does.
func agentScript(t *testing.T, version string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "vm-agent")
	script := "#!/bin/sh\n[ \"$1 $2\" = \"machine version\" ] && echo " + version + "\n"
	if err := os.WriteFile(path, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	return path
}

// The launcher's own answer, through every check it makes, with one all-passing control.
func TestTheMacLauncherShieldsOnlyWhenEveryCheckPasses(t *testing.T) {
	ctx := context.Background()
	_, set := fakeMacTools(t)
	binary := agentScript(t, "v1")
	if err := signAgentWithHardenedRuntime(ctx, binary); err != nil {
		t.Fatal(err)
	}
	if !(accountLauncher{}).ShieldsSecret(ctx, binary) {
		t.Fatal("a signed agent on a protected Mac is not shielded")
	}
	for name, c := range map[string]struct{ file, value string }{
		"SIP off":           {"sip", "System Integrity Protection status: disabled.\n"},
		"SIP custom":        {"sip", "System Integrity Protection status: enabled (Custom Configuration).\n"},
		"signature invalid": {"verify", "no"},
		"get-task-allow":    {"entitlements", "<plist><dict><key>com.apple.security.get-task-allow</key><true/></dict></plist>"},
		"a loosening right": {"entitlements", "<plist><dict><key>com.apple.security.cs.disable-library-validation</key><true/></dict></plist>"},
	} {
		set(c.file, c.value)
		if (accountLauncher{}).ShieldsSecret(ctx, binary) {
			t.Errorf("%s: shielded", name)
		}
		set("sip", sipEnabled+"\n")
		set("verify", "ok")
		set("entitlements", "")
	}
	if !(accountLauncher{}).ShieldsSecret(ctx, binary) {
		t.Fatal("the control did not come back")
	}
	if (accountLauncher{}).ShieldsSecret(ctx, agentScript(t, "v1")) {
		t.Error("an unsigned agent is shielded")
	}
	saved := binaryLstat
	binaryLstat = os.Lstat
	if os.Geteuid() != 0 && (accountLauncher{}).ShieldsSecret(ctx, binary) {
		t.Error("an agent its user can replace is shielded")
	}
	binaryLstat = saved
	csrutilPath = filepath.Join(t.TempDir(), "missing")
	if (accountLauncher{}).ShieldsSecret(ctx, binary) {
		t.Error("shielded although SIP could not be read")
	}
}

func TestSigningPutsOnlyARunningSignedAgentInPlace(t *testing.T) {
	ctx := context.Background()
	_, set := fakeMacTools(t)
	read := func(path string) string { raw, _ := os.ReadFile(path); return string(raw) }

	binary := agentScript(t, "v1")
	if err := signAgentWithHardenedRuntime(ctx, binary); err != nil {
		t.Fatal(err)
	}
	if err := agentSignatureProtects(ctx, binary); err != nil {
		t.Fatalf("not signed in place: %v", err)
	}
	if _, err := os.Stat(binary + ".signing"); !os.IsNotExist(err) {
		t.Errorf("the copy was left behind: %v", err)
	}
	signed := read(binary)
	if err := signAgentWithHardenedRuntime(ctx, binary); err != nil || read(binary) != signed {
		t.Errorf("a signed agent was signed again: %v", err)
	}

	for name, c := range map[string]struct{ file, value string }{
		"signing fails":            {"sign", "no"},
		"the signed copy fails":    {"signed-adds", "exit 3\n"},
		"the signed copy is other": {"signed-adds", "echo v2; exit 0\n"},
	} {
		binary := agentScript(t, "v1")
		before := read(binary)
		set(c.file, c.value)
		if err := signAgentWithHardenedRuntime(ctx, binary); err == nil || read(binary) != before {
			t.Errorf("%s: err=%v, replaced=%t", name, err, read(binary) != before)
		}
		set("sign", "ok")
		set("signed-adds", "")
	}
}

// On a Mac a new agent is signed before it replaces the running one, so the binary a slot starts
// from is always the signed one; one that cannot be signed is not installed.
func TestAMacUpdateInstallsOnlyASignedAgent(t *testing.T) {
	_, set := fakeMacTools(t)
	saved := signsAgent
	t.Cleanup(func() { signsAgent = saved })
	signsAgent = true
	r := newRig(t, &stubLauncher{})
	ctx := context.Background()
	if err := os.WriteFile(r.layout.Binary(), []byte("old"), 0o755); err != nil {
		t.Fatal(err)
	}
	read := func() string { raw, _ := os.ReadFile(r.layout.Binary()); return string(raw) }
	r.sam.files = map[string]string{"/api/agent/download": "#!/bin/sh\n[ \"$1 $2\" = \"machine version\" ] && echo new\n"}

	set("sign", "no")
	if updated, err := update(ctx, r.layout, r.slots.cp, wanted{AgentRelease: "new"}); updated || err == nil || read() != "old" {
		t.Errorf("an agent that could not be signed: updated=%v err=%v", updated, err)
	}
	set("sign", "ok")
	if updated, err := update(ctx, r.layout, r.slots.cp, wanted{AgentRelease: "new"}); !updated || err != nil {
		t.Fatalf("updated=%v err=%v", updated, err)
	}
	if err := agentSignatureProtects(ctx, r.layout.Binary()); err != nil {
		t.Errorf("the agent in place is not signed: %v", err)
	}
}

// A shield check cut short by a cancelled start says nothing about the binary: the slot keeps its
// record and no agent starts.
func TestACancelledStartKeepsTheShieldRecord(t *testing.T) {
	stub := &stubLauncher{}
	r := newRig(t, stub)
	slot, _, err := r.slots.allocate(createRequest{WorkspaceID: "WS1"})
	if err != nil {
		t.Fatal(err)
	}
	cancelled, cancel := context.WithCancel(context.Background())
	cancel()
	if err := r.slots.start(cancelled, slot); err == nil {
		t.Fatal("a cancelled start went on")
	}
	if !r.slots.get("WS1").SecretShielded {
		t.Error("a cancelled check cleared the record")
	}
	stub.mu.Lock()
	starts := stub.starts
	stub.mu.Unlock()
	if starts != 0 {
		t.Errorf("an agent started: %d", starts)
	}
	// The same unshielded answer on a live start does clear it.
	if err := r.slots.start(context.Background(), slot); err != nil {
		t.Fatal(err)
	}
	if r.slots.get("WS1").SecretShielded {
		t.Error("an unshielded start kept the record")
	}
}

// Only a Mac signs a new agent before it installs it; Linux machines have no codesign.
func TestOnlyAMacSignsItsAgent(t *testing.T) {
	if signsAgent != (runtime.GOOS == "darwin") {
		t.Errorf("signsAgent=%t on %s", signsAgent, runtime.GOOS)
	}
}
