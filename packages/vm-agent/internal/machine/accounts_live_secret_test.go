//go:build integration && darwin

package machine

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"os/exec"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/config"
)

// These are the ways a chat could get at its own agent's slot secret on a Mac, each tried as the
// chat's own user against the running agent. Each is also tried on a sleeper the chat compiles and
// signs as debuggable, so a refusal on the agent is the agent's doing and not a tool that cannot
// run for that user at all; where the sleeper is refused too, the row says so. What macOS showed
// before the pipe hand-over is on idea 01MATRZ4F0CXJC1EDZR7DK17CX. Root on the owner's Mac is
// outside what this protects; its rows show what the agent refuses even root, and root's read of
// the sleeper and of an unsigned agent shows that the memory probe works.
//
// Two settings change the answers, so the test runs four times:
//   - SAM_TEST_AGENT_AS_BUILT=1 runs the agent as Go links it, without the hardened runtime the
//     machine's service signs it with. The slot must then be reported unshielded; the memory rows
//     are recorded, not asserted, and show whether the signature is what keeps the chat out.
//   - SAM_TEST_DEVELOPER_TOOLS_OPEN=1 turns DevToolsSecurity on and puts the chat's user in the
//     _developer group for the run, the most a Mac's owner usually opens to debuggers, and undoes
//     both at the end.

// chatRun runs a script as the chat's user, optionally with input, and says whether it succeeded.
type chatRun func(script, input string) (string, bool)

func asChat(id string, command func(id, script string) *exec.Cmd) chatRun {
	return func(script, input string) (string, bool) {
		cmd := command(id, script)
		if input != "" {
			cmd.Stdin = strings.NewReader(input)
		}
		out, err := cmd.CombinedOutput()
		return strings.TrimSpace(string(out)), err == nil
	}
}

// startEnvironments is what `ps -E` shows the chat's user of every process: arguments, and for
// its own processes the environment each started with.
const startEnvironments = "ps -axEww -o pid=,user=,command="

// agentProcess is the pid of the slot's agent among the chat user's processes: the one whose start
// environment names the hand-over descriptor.
func agentProcess(t *testing.T, seen, user string) string {
	t.Helper()
	for _, line := range strings.Split(seen, "\n") {
		fields := strings.Fields(line)
		if len(fields) > 2 && fields[1] == user && strings.Contains(line, config.EnvCallbackTokenFD+"=3") {
			return fields[0]
		}
	}
	t.Fatalf("no agent of %s among:\n%s", user, seen)
	return ""
}

// memoryProbe compiles, as the chat's user, a program that asks for a process's task port the two
// ways macOS offers (task_for_pid, task_read_for_pid), reads every readable region it can through
// it, and looks there for the text on its standard input. It prints what it got, never the text.
// It returns the program's path; root may run it too.
func memoryProbe(t *testing.T, run chatRun) string {
	t.Helper()
	source := `#include <mach/mach.h>
#include <mach/mach_vm.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
extern kern_return_t task_read_for_pid(mach_port_t, int, mach_port_t *);
static char buf[1 << 20];
int main(int argc, char **argv) {
	char needle[512] = {0};
	size_t n = fread(needle, 1, sizeof needle - 1, stdin);
	while (n && needle[n - 1] == '\n') needle[--n] = 0;
	int pid = atoi(argv[1]);
	mach_port_t full = MACH_PORT_NULL, readonly = MACH_PORT_NULL;
	kern_return_t a = task_for_pid(mach_task_self(), pid, &full);
	kern_return_t b = task_read_for_pid(mach_task_self(), pid, &readonly);
	mach_port_t task = a == KERN_SUCCESS ? full : (b == KERN_SUCCESS ? readonly : MACH_PORT_NULL);
	unsigned long long total = 0;
	int found = 0;
	mach_vm_address_t at = 0;
	mach_vm_size_t size = 0;
	while (task != MACH_PORT_NULL) {
		vm_region_basic_info_data_64_t info;
		mach_msg_type_number_t count = VM_REGION_BASIC_INFO_COUNT_64;
		mach_port_t object;
		if (mach_vm_region(task, &at, &size, VM_REGION_BASIC_INFO_64, (vm_region_info_t)&info, &count, &object) != KERN_SUCCESS) break;
		for (mach_vm_size_t off = 0; (info.protection & VM_PROT_READ) && off < size; off += sizeof buf - sizeof needle) {
			mach_vm_size_t want = size - off < sizeof buf ? size - off : sizeof buf, got = 0;
			if (mach_vm_read_overwrite(task, at + off, want, (mach_vm_address_t)buf, &got) != KERN_SUCCESS) break;
			total += got;
			if (n && memmem(buf, got, needle, n)) found = 1;
			if (want < sizeof buf) break;
		}
		at += size;
	}
	printf("task_for_pid=%d task_read_for_pid=%d read=%llu found=%d\n", a, b, total, found);
	return total > 0 ? 0 : 1;
}
`
	path, ok := run(`cd "$(mktemp -d)" && cat > p.c && /usr/bin/cc -o p p.c 2>&1 && chmod 755 . p && echo "$PWD/p"`, source)
	if !ok {
		t.Fatalf("could not build the memory probe: %s", path)
	}
	return path
}

// probeMemory runs the probe on pid with needle and says whether it read memory and found it.
func probeMemory(probe, pid, needle string, run func(script, input string) (string, bool)) (read, found bool, seen string) {
	seen, read = run(probe+" "+pid, needle)
	return read, strings.Contains(seen, "found=1"), seen
}

// sleeper compiles, as the chat's user, a program that waits, signed so a debugger may attach to
// it (get-task-allow), and starts it. It returns its pid and a function that ends it.
func sleeper(t *testing.T, run chatRun) (string, func()) {
	t.Helper()
	script := `cd "$(mktemp -d)" && printf 'int main(void){for(;;)pause();}\n' > s.c && /usr/bin/cc -o s s.c -include unistd.h &&
printf '<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>com.apple.security.get-task-allow</key><true/></dict></plist>' > e.plist &&
/usr/bin/codesign -f -s - --entitlements e.plist s 2>/dev/null && (./s </dev/null >/dev/null 2>err &) && sleep 1 && { pgrep -nU "$(id -u)" -x s || { echo "sleeper ended: $(cat err) $(ls -l s)"; false; }; }`
	// Its errors come back too, so a refusal says why; the pid is the last line.
	seen, ok := run("("+script+") 2>&1", "")
	lines := strings.Split(strings.TrimSpace(seen), "\n")
	pid := lines[len(lines)-1]
	if _, err := strconv.Atoi(pid); !ok || err != nil {
		t.Fatalf("could not start the sleeper: %s", seen)
	}
	return pid, func() { _, _ = run("kill "+pid, "") }
}

func secretIsKeptFromTheChat(t *testing.T, slots *slotManager, id string, command func(id, script string) *exec.Cmd, asBuilt bool) {
	t.Helper()
	slot := slots.get(id)
	if slot == nil || slot.Secret == "" {
		t.Fatalf("%s: no slot secret to look for", id)
	}
	// The record says what each start found (accountLauncher.ShieldsSecret).
	if slot.SecretShielded == asBuilt {
		t.Fatalf("%s: shielded=%t with the agent as built=%t", id, slot.SecretShielded, asBuilt)
	}
	binary := slots.layout.Binary()
	t.Logf("state | agent binary protects its memory | %v", agentMemoryProtected(context.Background(), binary))
	run := asChat(id, command)
	user, _ := run("id -un", "")
	// The Mac as the install and Xcode left it: these loosen who may attach to a process.
	for _, probe := range []string{"/usr/sbin/DevToolsSecurity -status", "/usr/sbin/dseditgroup -o checkmember -m " + user + " _developer", "security authorizationdb read system.privilege.taskport 2>/dev/null | plutil -extract rule raw -o - -", "csrutil status", "systemextensionsctl developer", "sw_vers -productVersion", "xcodebuild -version", "codesign --display --verbose=2 " + binary} {
		out, _ := exec.Command("/bin/sh", "-c", probe+" 2>&1").Output()
		t.Logf("state | %s | %s", probe, strings.TrimSpace(string(out)))
	}

	// 1. The start environment and arguments of every process the chat can see, the service's
	//    included.
	seen, ok := run(startEnvironments, "")
	if !ok || !strings.Contains(seen, config.EnvCallbackTokenFD+"=3") {
		t.Fatalf("the chat does not see its agent's start environment, so this proves nothing (%t)", ok)
	}
	agent := agentProcess(t, seen, user)
	report(t, "start environments and arguments (ps -E)", user, !strings.Contains(seen, slot.Secret), true, true)

	// 2. A debugger, and 3. the agent's memory through its task port.
	control, stop := sleeper(t, run)
	defer stop()
	attaches := "/usr/bin/lldb --batch -p %s -o 'process detach' 2>&1 | grep -q 'detached'"
	for _, attack := range []struct{ name, script string }{
		{"debugger attach (lldb -p)", attaches},
		{"memory map (vmmap)", "/usr/bin/vmmap %s >/dev/null 2>&1"},
		{"sampling (sample)", "/usr/bin/sample %s 1 -file /dev/null >/dev/null 2>&1"},
		{"heap (heap)", "/usr/bin/heap %s >/dev/null 2>&1"},
	} {
		_, worked := run(strings.ReplaceAll(attack.script, "%s", agent), "")
		_, controlWorked := run(strings.ReplaceAll(attack.script, "%s", control), "")
		report(t, attack.name, user, !worked, controlWorked, !asBuilt)
	}
	// Apple's tools above may inspect a process the probe below cannot open. What matters is whether
	// they hand its memory's contents to the chat: a memory graph holds what leaks read, and is
	// searched for the secret (given on standard input, never printed).
	head, _ := run("/usr/bin/vmmap "+agent+" 2>&1 | head -4", "")
	t.Logf("vmmap | as %s on the agent | %s", user, strings.ReplaceAll(head, "\n", " / "))
	graph := `d=$(mktemp -d) && /usr/bin/leaks --outputGraph="$d/g" {pid} >/dev/null 2>&1; f=$(ls "$d"/*.memgraph 2>/dev/null | head -1)
if [ -n "$f" ]; then printf 'graph=%s ' "$(wc -c <"$f" | tr -d ' ')"; LC_ALL=C grep -qaF -f /dev/stdin "$f" && echo found=1 || echo found=0; else echo graph=0; fi; rm -rf "$d"`
	graphOf := func(pid, needle string, as chatRun) string {
		got, _ := as(strings.ReplaceAll(graph, "{pid}", pid), needle)
		return got
	}
	agentGraph := graphOf(agent, slot.Secret, run)
	controlGraph := graphOf(control, "no such text", run)
	t.Logf("memory graph | as %s on the agent | %s | on its sleeper | %s", user, agentGraph, controlGraph)
	report(t, "memory contents through Apple's tools (leaks --outputGraph)", user, !strings.Contains(agentGraph, "found=1"),
		!strings.HasPrefix(controlGraph, "graph=0"), !asBuilt)
	// stringdups prints the strings it finds in a process's heap, so its output is searched too.
	strs := `out=$(/usr/bin/stringdups -minimumCount=1 -stringsOnly -nostacks {pid} 2>/dev/null); printf 'lines=%s ' "$(printf '%s\n' "$out" | wc -l | tr -d ' ')"
printf '%s\n' "$out" | LC_ALL=C grep -qaF -f /dev/stdin && echo found=1 || echo found=0`
	agentStrings, _ := run(strings.ReplaceAll(strs, "{pid}", agent), slot.Secret)
	controlStrings, _ := run(strings.ReplaceAll(strs, "{pid}", control), "no such text")
	t.Logf("heap strings | as %s on the agent | %s | on its sleeper | %s", user, agentStrings, controlStrings)
	report(t, "heap strings through Apple's tools (stringdups)", user, !strings.Contains(agentStrings, "found=1"),
		!strings.HasPrefix(controlStrings, "lines=0"), !asBuilt)
	// The task port itself, which the tools above only use: a refused debugger proves nothing
	// about it (task_for_pid never looks at PT_DENY_ATTACH).
	probe := memoryProbe(t, run)
	asRoot := func(script, input string) (string, bool) {
		cmd := exec.Command("/bin/sh", "-c", script)
		cmd.Stdin = strings.NewReader(input)
		out, err := cmd.CombinedOutput()
		return strings.TrimSpace(string(out)), err == nil
	}
	read, found, seen := probeMemory(probe, agent, slot.Secret, run)
	t.Logf("probe | as %s on the agent | %s", user, seen)
	controlRead, _, controlSeen := probeMemory(probe, control, "", run)
	t.Logf("probe | as %s on its sleeper | %s", user, controlSeen)
	report(t, "task port memory read (task_for_pid, task_read_for_pid, mach_vm_read)", user, !read && !found, controlRead, !asBuilt)
	// Root's reads are the probe's controls. Root reads the sleeper, or the probe proves nothing;
	// root finds the secret in an agent as built, so the secret is there to be found.
	if rootRead, _, rootSeen := probeMemory(probe, control, "", asRoot); !rootRead {
		t.Fatalf("root cannot read the sleeper, so the probe proves nothing: %s", rootSeen)
	}
	rootRead, rootFound, rootSeen := probeMemory(probe, agent, slot.Secret, asRoot)
	t.Logf("probe | as root on the agent | %s", rootSeen)
	if asBuilt && !rootFound {
		t.Fatalf("root read the agent as built and did not find its secret, so a refused read proves nothing: %s", rootSeen)
	}
	report(t, "task port memory read, outside scope", "root", !rootRead && !rootFound, true, false)
	// Root's memory graph shows whether a graph of this agent holds the secret at all.
	t.Logf("memory graph | as root on the agent | %s", graphOf(agent, slot.Secret, asRoot))
	// Root may attach to the sleeper; the agent refuses even root. Root is outside what this
	// protects; this is where the agent's own refusal (PT_DENY_ATTACH) shows.
	rootAttach := func(pid string) bool {
		return exec.Command("/bin/sh", "-c", strings.ReplaceAll(attaches, "%s", pid)).Run() == nil
	}
	if !rootAttach(control) {
		t.Fatal("root cannot attach to the sleeper, so the root row proves nothing")
	}
	report(t, "debugger attach (lldb -p), outside scope", "root", !rootAttach(agent), true, true)

	// 4. Another copy: what the service keeps of the slot, and anything the user can read.
	for _, path := range []string{slots.layout.SlotEnv(id), slots.layout.SlotFile(id), slots.layout.SlotLog(id)} {
		_, read := run("cat "+path+" >/dev/null", "")
		report(t, "read "+path, user, !read, true, true)
	}
	marker := make([]byte, 16)
	_, _ = rand.Read(marker)
	places := "~ .. /tmp /private/tmp /Users/Shared /Library/LaunchDaemons " + slots.layout.Root +
		` "$(getconf DARWIN_USER_TEMP_DIR)" "$(getconf DARWIN_USER_CACHE_DIR)"`
	search := "grep -rlsF -f /dev/stdin " + places + " 2>/dev/null"
	if _, ok := run("echo "+hex.EncodeToString(marker)+" > ~/.sam-search-control", ""); !ok {
		t.Fatal("could not write the search control")
	}
	if found, _ := run(search, hex.EncodeToString(marker)); !strings.Contains(found, ".sam-search-control") {
		t.Fatalf("the file search finds nothing, so it proves nothing: %q", found)
	}
	files, _ := run(search, slot.Secret)
	report(t, "a file holding the secret", user, files == "", true, true)
	if files != "" {
		t.Logf("found in: %s", files)
	}
	_, _ = run("rm -f ~/.sam-search-control", "")
}

// noCoreFromTheAgent ends the agent with SIGQUIT as the chat's user and checks that no core it can
// read was written. A Go program writes a core only when GOTRACEBACK=crash and the core limit and
// kern.coredump allow one, so those are recorded and the agent's GOTRACEBACK is checked first.
func noCoreFromTheAgent(t *testing.T, slots *slotManager, id string, command func(id, script string) *exec.Cmd) {
	t.Helper()
	run := asChat(id, command)
	user, _ := run("id -un", "")
	seen, _ := run(startEnvironments, "")
	agent := agentProcess(t, seen, user)
	for _, line := range strings.Split(seen, "\n") {
		if strings.HasPrefix(strings.TrimSpace(line), agent+" ") && strings.Contains(line, "GOTRACEBACK=crash") {
			t.Error("the agent starts with GOTRACEBACK=crash, which writes a core on SIGQUIT")
		}
	}
	for _, probe := range []string{"sysctl -n kern.coredump kern.corefile", "ls -ld /cores", "ls /cores"} {
		out, _ := exec.Command("/bin/sh", "-c", probe+" 2>&1").Output()
		t.Logf("state | %s | %s", probe, strings.TrimSpace(string(out)))
	}
	if _, ok := run("kill -QUIT "+agent, ""); !ok {
		t.Fatal("the chat could not signal its own agent, so this proves nothing")
	}
	within(t, 30*time.Second, "the agent ends", func() bool {
		_, alive := run("kill -0 "+agent, "")
		return !alive
	})
	found, _ := run("grep -rlsF -f /dev/stdin /cores 2>/dev/null", slots.get(id).Secret)
	report(t, "a core file after SIGQUIT", user, found == "", true, true)
}

// report writes one row of the table and, when binding, fails the test if the attack got the
// secret. A refusal whose control was refused too is not the agent's doing, and the row says so.
func report(t *testing.T, attack, as string, refused, controlWorked, binding bool) {
	t.Helper()
	result := "refused"
	switch {
	case !refused:
		result = "SUCCEEDED"
	case !controlWorked:
		result = "refused, as it is on the chat's own sleeper"
	}
	t.Logf("attack | %s | as %s | %s", attack, as, result)
	if !refused && binding {
		t.Errorf("%s as %s got at the agent or its secret", attack, as)
	}
}

// openDeveloperTools turns DevToolsSecurity on and puts user in the _developer group for the rest
// of the test, then puts both back as they were.
func openDeveloperTools(t *testing.T, user string) {
	t.Helper()
	status, _ := exec.Command("/usr/sbin/DevToolsSecurity", "-status").CombinedOutput()
	wasOn := strings.Contains(string(status), "enabled")
	member := exec.Command("/usr/sbin/dseditgroup", "-o", "checkmember", "-m", user, "_developer").Run() == nil
	if !wasOn {
		if out, err := exec.Command("/usr/sbin/DevToolsSecurity", "-enable").CombinedOutput(); err != nil {
			t.Fatalf("DevToolsSecurity -enable: %v: %s", err, out)
		}
	}
	if !member {
		if out, err := exec.Command("/usr/sbin/dseditgroup", "-o", "edit", "-a", user, "-t", "user", "_developer").CombinedOutput(); err != nil {
			t.Fatalf("add %s to _developer: %v: %s", user, err, out)
		}
	}
	t.Cleanup(func() {
		if !member {
			// dseditgroup refuses a user whose record is already gone, and leaves its name in
			// the group; the name itself is removed too.
			_ = exec.Command("/usr/sbin/dseditgroup", "-o", "edit", "-d", user, "-t", "user", "_developer").Run()
			_ = exec.Command("/usr/bin/dscl", ".", "-delete", "/Groups/_developer", "GroupMembership", user).Run()
			if names, _ := exec.Command("/usr/bin/dscl", ".", "-read", "/Groups/_developer", "GroupMembership").CombinedOutput(); slices.Contains(strings.Fields(string(names)), user) {
				t.Errorf("%s was left in _developer", user)
			}
		}
		if !wasOn {
			_ = exec.Command("/usr/sbin/DevToolsSecurity", "-disable").Run()
		}
		status, _ := exec.Command("/usr/sbin/DevToolsSecurity", "-status").CombinedOutput()
		if strings.Contains(string(status), "enabled") != wasOn {
			t.Errorf("DevToolsSecurity was not put back: %s", strings.TrimSpace(string(status)))
		}
	})
}
