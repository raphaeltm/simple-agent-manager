package machine

import (
	"io/fs"
	"os"
	"path/filepath"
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
