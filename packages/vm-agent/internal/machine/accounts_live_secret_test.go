//go:build integration && darwin

package machine

import (
	"crypto/rand"
	"encoding/hex"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/config"
)

// These are the places a chat could find its own agent's slot secret on a Mac, each tried as the
// chat's own user: the start environment of every process it can see, the service's record of the
// slot, the places a chat can write and the service's folder, and a core of the agent.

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

func secretIsKeptFromTheChat(t *testing.T, slots *slotManager, id string, command func(id, script string) *exec.Cmd) {
	t.Helper()
	slot := slots.get(id)
	if slot == nil || slot.Secret == "" {
		t.Fatalf("%s: no slot secret to look for", id)
	}
	run := asChat(id, command)
	user, _ := run("id -un", "")

	// 1. The start environment and arguments of every process the chat can see, the service's
	//    included. The chat sees its agent's own, or this proves nothing.
	seen, ok := run(startEnvironments, "")
	if !ok || !strings.Contains(seen, config.EnvCallbackTokenFD+"=3") {
		t.Fatalf("the chat does not see its agent's start environment, so this proves nothing (%t)", ok)
	}
	agentProcess(t, seen, user)
	report(t, "start environments and arguments (ps -E)", user, !strings.Contains(seen, slot.Secret))

	// 2. What the service keeps of the slot, and the places the user can write. Each file is there,
	//    or a refused read proves nothing.
	for _, path := range []string{slots.layout.SlotEnv(id), slots.layout.SlotFile(id), slots.layout.SlotLog(id)} {
		if _, err := os.Stat(path); err != nil {
			t.Fatalf("%s is not there, so a refused read proves nothing: %v", path, err)
		}
		_, read := run("cat "+path+" >/dev/null", "")
		report(t, "read "+path, user, !read)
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
	report(t, "a file holding the secret", user, files == "")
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
	report(t, "a core file after SIGQUIT", user, found == "")
}

// report writes one row of the table and fails the test if the chat got the secret.
func report(t *testing.T, attempt, as string, refused bool) {
	t.Helper()
	result := "refused"
	if !refused {
		result = "SUCCEEDED"
		t.Errorf("%s as %s got the secret", attempt, as)
	}
	t.Logf("attempt | %s | as %s | %s", attempt, as, result)
}
