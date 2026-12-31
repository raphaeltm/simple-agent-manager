//go:build integration && darwin

package machine

import (
	"context"
	"errors"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"
)

// TestBuildsOnARealMac has chats build the same Swift package. It needs root, Xcode, and an agent binary
// like TestAccountsOnARealMac.
func TestBuildsOnARealMac(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Fatal("run this as root")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Minute)
	defer cancel()
	root, err := os.MkdirTemp("/opt", "sam-test-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(root) })
	layout := Layout{Root: root}
	if err := errors.Join(os.Chmod(root, 0o755), layout.create(), command(ctx, "/bin/cp", os.Getenv("SAM_AGENT_BINARY"), layout.Binary())); err != nil {
		t.Fatal(err)
	}
	made, err := newAccountLauncher(ctx, layout)
	if err != nil {
		t.Fatal(err)
	}
	l := made.(accountLauncher)
	t.Cleanup(func() {
		if err := l.RemoveAll(context.Background()); err != nil {
			t.Error(err)
		}
	})
	if err := l.Tools(ctx); err != nil {
		t.Fatal(err)
	}
	r := newRigAt(t, l, layout)
	listener, err := listenForSlotsWith(ctx, layout, net.Listen)
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = http.Serve(listener, r.broker) }()
	in := func(id, script string) (string, error) {
		number, err := l.number(layout.SlotDir(id))
		if err != nil {
			t.Fatal(err)
		}
		env, err := os.ReadFile(layout.SlotEnv(id))
		if err != nil {
			t.Fatal(err)
		}
		cmd := l.as(number, "/bin/bash", "-c", "umask 077; "+script)
		cmd.Env, cmd.Dir = strings.Split(strings.TrimSpace(string(env)), "\n"), filepath.Join(layout.Chats(), strconv.Itoa(number), "work")
		out, err := cmd.CombinedOutput()
		return strings.TrimSpace(string(out)), err
	}
	start := func(id, project string) string {
		t.Helper()
		slot, _, err := r.slots.allocate(createRequest{WorkspaceID: id, ProjectID: project})
		if err == nil {
			err = r.slots.start(ctx, slot)
		}
		if err != nil {
			logs, _ := os.ReadFile(layout.SlotLog(id))
			t.Fatalf("%v\n%s", err, logs)
		}
		if out, err := in(id, livePackage); err != nil {
			t.Fatalf("%v\n%s", err, out)
		}
		folder, err := os.Readlink(layout.SlotDir(id))
		if err != nil {
			t.Fatal(err)
		}
		return folder
	}
	sleep := func(id string) {
		t.Helper()
		if err := errors.Join(r.slots.markDeleting(id, "", true), r.slots.remove(ctx, id)); err != nil {
			t.Fatal(err)
		}
	}
	// Without the last setting, Xcode measures the code coverage of a package in every build.
	const xcodebuild = "xcodebuild -scheme Probe -destination 'platform=macOS' COMPILATION_CACHE_ENABLE_DIAGNOSTIC_REMARKS=YES CLANG_COVERAGE_MAPPING=NO "
	const build = "cd p && " + xcodebuild + "build 2>&1"
	compiles := func(id string) (hits, misses int) {
		t.Helper()
		began := time.Now()
		out, err := in(id, build)
		if err != nil {
			t.Fatalf("%s: %v\n%s", id, err, tail(out, 3000))
		}
		hits, misses = len(cacheHit.FindAllString(out, -1)), len(cacheMiss.FindAllString(out, -1))
		t.Logf("%s built in %s: %d hits, %d misses", id, time.Since(began).Round(100*time.Millisecond), hits, misses)
		// Also a warning that comes from the cache names the file in this chat.
		folder, _ := os.Readlink(layout.SlotDir(id))
		for _, line := range warning.FindAllString(out, -1) {
			if !strings.HasPrefix(line, folder+"/work/p/Sources/Probe/probe2.swift:") {
				t.Errorf("%s: a warning names another file: %s", id, line)
			}
		}
		if !warning.MatchString(out) {
			t.Errorf("%s: the warning is missing", id)
		}
		return hits, misses
	}

	first := start("FIRST", "P")
	if hits, misses := compiles("FIRST"); hits > misses || misses == 0 {
		t.Errorf("the first chat had %d hits and %d misses", hits, misses)
	}
	// The test looks for its own source. With Xcode's fixed names it would not be there.
	const test = "cd p && " + xcodebuild + "build-for-testing 2>&1 | grep error: ; " + `xcrun xctest ~/Library/Developer/Xcode/DerivedData/*/Build/Products/Debug/ProbeTests.xctest 2>&1`
	if out, err := in("FIRST", test); err != nil {
		t.Errorf("a test that reads a file next to it: %v\n%s", err, tail(out, 1500))
	}
	if out, _ := in("FIRST", `cd p && echo 'let broken: Int = "x"' >> Sources/Probe/probe1.swift && `+xcodebuild+`build 2>&1 | grep -m1 'error: '; sed -i '' '$d' Sources/Probe/probe1.swift`); !strings.HasPrefix(out, first+"/work/p/Sources/Probe/probe1.swift:") {
		t.Errorf("a mistake is reported as %q", out)
	}

	// It leaves names for a file of root's there, and SAM's own folder is closed to it.
	secret := filepath.Join(root, "secret")
	if err := os.WriteFile(secret, []byte("root"), 0o600); err != nil {
		t.Fatal(err)
	}
	if out, err := in("FIRST", "chmod +a 'everyone deny read' ../cache/xcode/* && ln "+secret+" ../cache/xcode/same && ln -s "+secret+" ../cache/xcode/link"); err != nil {
		t.Fatalf("%v %s", err, out)
	}
	sleep("FIRST")
	kept := filepath.Join(buildCaches{layout}.root(), "P@"+newHostTools().xcode(ctx))
	within(t, time.Minute, "what the first chat compiled is kept", func() bool { return exists(kept) })
	if exists(filepath.Join(first, "cache")) {
		t.Fatalf("kept: %v, still with the chat: %v", exists(kept), exists(filepath.Join(first, "cache")))
	}
	if info, err := os.Stat(secret); err != nil || info.Mode().Perm() != 0o600 || exists(filepath.Join(kept, "same")) || exists(filepath.Join(kept, "link")) {
		t.Errorf("a file of root's: %v %v", info, err)
	}
	if left, err := output(ctx, "/usr/bin/find", kept, "(", "!", "-user", "root", "-o", "-perm", "+077", ")"); err != nil || left != "" {
		t.Errorf("not root's alone: %q %v", left, err)
	}
	size, err := takeOver(ctx, kept, 0, maxBuildCache)
	files, _ := output(ctx, "/bin/sh", "-c", `find "$0" | wc -l`, kept)
	t.Logf("%d MB in %s files are kept, %v", size>>20, files, err)

	second := start("SECOND", "P")
	if second == first {
		t.Fatal("the second chat has the folder of the first, so this proves nothing")
	}
	if hits, misses := compiles("SECOND"); misses > 0 || hits == 0 {
		t.Errorf("the second chat had %d hits and %d misses", hits, misses)
	}
	if out, err := in("SECOND", test); err != nil {
		t.Errorf("a test that reads a file next to it, in the second chat: %v\n%s", err, tail(out, 1500))
	}
	if note, err := os.ReadFile((buildCaches{layout}).note("SECOND")); err != nil || time.Since(bornAt(string(note))) > time.Hour {
		t.Errorf("the age of the second chat's copy: %q %v", note, err)
	}
	// Another project starts from nothing, although there is a cache.
	if start("STRANGER", "Q"); !exists(kept) {
		t.Fatal("nothing is kept, so this proves nothing")
	}
	if hits, misses := compiles("STRANGER"); hits > misses || misses == 0 {
		t.Errorf("another project had %d hits and %d misses", hits, misses)
	}
	if out, err := in("SECOND", "ls "+filepath.Join(layout.Root, "caches")+" "+buildCaches{layout}.root()+" 2>&1"); err == nil {
		t.Errorf("a chat sees what is kept: %s", out)
	}
	// A build folder at the top of the disk: without SAM_ROOT every path would get a fixed name.
	top, err := os.MkdirTemp("/tmp", "sam-test-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(top) })
	number, err := l.number(layout.SlotDir("SECOND"))
	if err != nil {
		t.Fatal(err)
	}
	// Xcode's clean deletes only a folder with this mark.
	if err := errors.Join(os.Chown(top, firstUserID+number, -1), command(ctx, "/usr/bin/xattr", "-w", "com.apple.xcode.CreatedByBuildSystem", "true", top)); err != nil {
		t.Fatal(err)
	}
	for setting, want := range map[string]bool{"SYMROOT=" + top: false, `SYMROOT="$TMPDIR/a/b"`: true, "CLANG_COVERAGE_MAPPING=YES": false, "": true} {
		out, err := in("SECOND", "cd p && "+xcodebuild+setting+" clean build 2>&1")
		if fixed := strings.Contains(out, `=/\^chat`); err != nil || fixed != want {
			t.Errorf("fixed names with %q: %v, want %v (%v)\n%s", setting, fixed, want, err, tail(out, 1500))
		}
	}
	// A cache with far too many files is dropped, and does not keep the chat from sleeping.
	if out, err := in("SECOND", "cd ../cache/xcode && mkdir many && cd many && jot 150000 | xargs touch"); err != nil {
		t.Fatalf("%v %s", err, out)
	}
	began := time.Now()
	sleep("SECOND")
	if took := time.Since(began); took > 10*time.Second {
		t.Errorf("a chat with 150000 files in its cache sleeps only after %s", took)
	}
	within(t, time.Minute, "a cache that is too full is dropped", func() bool { return !exists(kept) })
}

var (
	cacheHit  = regexp.MustCompile(`(?i)cache hit`)
	cacheMiss = regexp.MustCompile(`(?i)cache miss`)
	warning   = regexp.MustCompile(`(?m)^.*warning: look here`)
)

// livePackage has enough files for a build to be told apart from none, and a test next to its source.
const livePackage = `mkdir -p p/Sources/Probe p/Sources/CProbe/include p/Tests/ProbeTests && cd p &&
printf '%s\n' '// swift-tools-version:5.9' 'import PackageDescription' 'let package = Package(name: "Probe", products: [.library(name: "Probe", targets: ["Probe"])], targets: [.target(name: "CProbe"), .target(name: "Probe", dependencies: ["CProbe"]), .testTarget(name: "ProbeTests", dependencies: ["Probe"])])' > Package.swift &&
echo 'int probe(void);' > Sources/CProbe/include/c.h && printf '#include "c.h"\nint probe(void) { return 1; }\n' > Sources/CProbe/c.c &&
for i in $(seq 40); do printf 'import CProbe\nimport Foundation\npublic struct P%s: Codable { public init() {}; public var a = [String: Int](); public func f() -> Int { Int(probe()) + a.values.reduce(0, +) } }\n' $i > Sources/Probe/probe$i.swift; done && echo '#warning("look here")' >> Sources/Probe/probe2.swift &&
printf 'import XCTest\nimport Probe\nfinal class T: XCTestCase { func testIt() { XCTAssertEqual(P1().f(), 1); XCTAssertTrue(FileManager.default.fileExists(atPath: #filePath)) } }\n' > Tests/ProbeTests/t.swift`
