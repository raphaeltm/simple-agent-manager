//go:build !(integration && darwin)

package machine

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

// cronTool stands in for the Mac's crontab, run as root, on a Mac whose service has no Full Disk
// Access: the service may not delete a table itself (its folder refuses), but the tool can.
type cronTool struct {
	mu    sync.Mutex
	ran   [][]string
	fails bool
	// ignores: the tool says it worked and leaves the table.
	ignores bool
}

// forget drops the runs so far: a chat's claim runs the tool too, before a test plants anything.
func (c *cronTool) forget() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.ran = nil
}

func (c *cronTool) calls() [][]string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return slices.Clone(c.ran)
}

// withCronTool puts cronTool in front of the Mac's other tools, and plants nothing: the tables folder is
// empty and open until a test closes it.
func withCronTool(t *testing.T) *cronTool {
	t.Helper()
	if os.Geteuid() == 0 {
		t.Skip("root deletes in a folder that refuses: the refusal cannot be made")
	}
	records := launchdRecords // the launchd world's, which plantingRoots would move
	plantingRoots(t)
	launchdRecords = records
	tool, inner := &cronTool{}, hostRun
	t.Cleanup(func() { hostRun = inner })
	hostRun = func(ctx context.Context, name string, args ...string) error {
		if name != "/usr/bin/crontab" {
			return inner(ctx, name, args...)
		}
		tool.mu.Lock()
		defer tool.mu.Unlock()
		if deadline, ok := ctx.Deadline(); !ok || time.Until(deadline) > cronToolTimeout {
			t.Errorf("crontab ran without its own bound (deadline %v, set %v)", time.Until(deadline), ok)
		}
		tool.ran = append(tool.ran, append([]string{name}, args...))
		if tool.fails {
			return errors.New("exit status 1: crontab: not allowed")
		}
		if tool.ignores {
			return nil
		}
		if len(args) != 3 || args[0] != "-u" || args[2] != "-r" {
			return errors.New("unexpected arguments")
		}
		return removeAsRoot(filepath.Join(scheduleRoot, "tabs", args[1]))
	}
	return tool
}

// removeAsRoot deletes a table whatever its folder lets the service do, as the tool run as root does;
// with no table it fails, as the tool does.
func removeAsRoot(table string) error {
	folder := filepath.Dir(table)
	info, err := os.Stat(folder)
	if err != nil {
		return err
	}
	if err := os.Chmod(folder, 0o755); err != nil {
		return err
	}
	defer func() { _ = os.Chmod(folder, info.Mode().Perm()) }()
	if err := os.Remove(table); err != nil {
		return errors.New("exit status 1: crontab: no crontab for the user")
	}
	return nil
}

// plantTable leaves a cron table for number, as an administrator over ssh can, and closes the folder
// to the service with perm: 0o555 refuses the delete, 0o000 also the look.
func plantTable(t *testing.T, number int, perm os.FileMode) string {
	t.Helper()
	folder := filepath.Join(scheduleRoot, "tabs")
	table := filepath.Join(folder, accountName(number))
	if err := os.WriteFile(table, []byte("* * * * * true\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(folder, perm); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(folder, 0o755) })
	return table
}

func openTables(t *testing.T) {
	t.Helper()
	if err := os.Chmod(filepath.Join(scheduleRoot, "tabs"), 0o755); err != nil {
		t.Fatal(err)
	}
}

func ranTheTool(c *cronTool, number int) bool {
	return slices.ContainsFunc(c.calls(), func(call []string) bool {
		return slices.Equal(call, []string{"/usr/bin/crontab", "-u", accountName(number), "-r"})
	})
}

// A cron table the service may not delete is removed by the system's tool, on release and on the
// check before a new chat, and the number goes to the next chat.
func TestACronTableTheServiceMayNotDeleteIsRemovedByTheSystemTool(t *testing.T) {
	t.Run("release", func(t *testing.T) {
		l, _ := onAMacWithLaunchd(t)
		tool := withCronTool(t)
		first := newChat(t, l, "A")
		tool.forget()
		table := plantTable(t, first, 0o555)
		if err := endChat(t, l, "A"); err != nil {
			t.Fatalf("the release of a chat whose cron table the tool removes: %v", err)
		}
		if exists(table) || !ranTheTool(tool, first) {
			t.Fatalf("the table is still there (%v), or the tool did not run: %q", exists(table), tool.calls())
		}
		if exists(l.layout.clearing(first)) || l.layout.isRetired(first) {
			t.Fatalf("the number waits (%v) or is retired (%v)", exists(l.layout.clearing(first)), l.layout.isRetired(first))
		}
		if got := newChat(t, l, "B"); got != first {
			t.Errorf("the next chat got %d, want %d", got, first)
		}
	})
	t.Run("sleep", func(t *testing.T) {
		// A sleeping chat keeps its number and files, not its cron jobs: none runs while it sleeps, and
		// the chat that wakes finds no table.
		l, _ := onAMacWithLaunchd(t)
		tool := withCronTool(t)
		first := newChat(t, l, "A")
		tool.forget()
		table := plantTable(t, first, 0o555)
		if err := l.RemoveKeepingFiles(t.Context(), "A"); err != nil {
			t.Fatalf("the sleep of a chat whose cron table the tool removes: %v", err)
		}
		if exists(table) || !ranTheTool(tool, first) {
			t.Fatalf("the table is still there (%v), or the tool did not run: %q", exists(table), tool.calls())
		}
		if exists(l.layout.clearing(first)) || l.layout.isRetired(first) {
			t.Fatalf("the number waits (%v) or is retired (%v)", exists(l.layout.clearing(first)), l.layout.isRetired(first))
		}
		if got := newChat(t, l, "A"); got != first || exists(table) {
			t.Errorf("the chat woke on %d (want %d), table back %v", got, first, exists(table))
		}
	})
	t.Run("claim", func(t *testing.T) {
		l, _ := onAMacWithLaunchd(t)
		tool := withCronTool(t)
		first := newChat(t, l, "A")
		if err := endChat(t, l, "A"); err != nil {
			t.Fatal(err)
		}
		// An administrator left a table for the number since its chat ended.
		tool.forget()
		table := plantTable(t, first, 0o555)
		if got := newChat(t, l, "B"); got != first || l.layout.isRetired(first) {
			t.Errorf("the next chat got %d (want %d), retired %v", got, first, l.layout.isRetired(first))
		}
		if exists(table) || !ranTheTool(tool, first) {
			t.Errorf("the table is still there (%v), or the tool did not run: %q", exists(table), tool.calls())
		}
	})
	t.Run("no table", func(t *testing.T) {
		// The tool says there is none, which is no failure, and nothing is logged.
		l, _ := onAMacWithLaunchd(t)
		tool := withCronTool(t)
		logs := captureLogs(t)
		first := newChat(t, l, "A")
		if !ranTheTool(tool, first) {
			t.Errorf("the claim did not run the tool: %q", tool.calls())
		}
		tool.forget()
		if err := endChat(t, l, "A"); err != nil {
			t.Fatal(err)
		}
		if !ranTheTool(tool, first) || exists(l.layout.clearing(first)) {
			t.Errorf("the release did not run the tool (%q), or the number waits", tool.calls())
		}
		if strings.Contains(logs.String(), "cron jobs") {
			t.Errorf("a user with no table was logged: %s", logs)
		}
	})
}

// warned picks out the clear's warning about the tool, so a field of another line cannot answer for it.
func warned(logs *lockedBuffer) string {
	for _, line := range strings.Split(logs.String(), "\n") {
		if strings.Contains(line, "did not remove the cron jobs") {
			return line
		}
	}
	return ""
}

// When the tool fails, or says it worked and leaves the table, the table stays: the check finds it and
// keeps the number from the next chat, on release and on claim. A failure is logged with the user and
// the tool's error.
func TestACronTableTheToolLeavesKeepsTheNumber(t *testing.T) {
	for _, tc := range []struct {
		name    string
		ignores bool
	}{{"the tool fails", false}, {"the tool says it worked", true}} {
		t.Run(tc.name+"/release", func(t *testing.T) {
			l, _ := onAMacWithLaunchd(t)
			tool := withCronTool(t)
			tool.fails, tool.ignores = !tc.ignores, tc.ignores
			logs := captureLogs(t)
			first := newChat(t, l, "A")
			table := plantTable(t, first, 0o555)
			if err := l.Remove(t.Context(), "A"); err == nil {
				t.Fatal("a chat whose cron table stayed was removed")
			}
			if !exists(table) {
				t.Fatal("the table went although the tool left it")
			}
			if note, ok := readNote(l.layout.clearing(first)); !ok || note.State != stateFound || !strings.Contains(note.Reason, "jobs of "+accountName(first)) {
				t.Errorf("the number is not held for the table: %+v (%v)", note, ok)
			}
			if line := warned(logs); tc.ignores != (line == "") || (!tc.ignores && (!strings.Contains(line, "user="+accountName(first)) || !strings.Contains(line, "not allowed"))) {
				t.Errorf("the warning is %q, with the tool failing %v", line, !tc.ignores)
			}
			if got := newChat(t, l, "B"); got == first {
				t.Error("a new chat got the number of a chat whose table stayed")
			}
		})
		t.Run(tc.name+"/claim", func(t *testing.T) {
			l, _ := onAMacWithLaunchd(t)
			tool := withCronTool(t)
			logs := captureLogs(t)
			first := newChat(t, l, "A")
			if err := endChat(t, l, "A"); err != nil {
				t.Fatal(err)
			}
			tool.forget()
			table := plantTable(t, first, 0o555)
			tool.mu.Lock()
			tool.fails, tool.ignores = !tc.ignores, tc.ignores
			tool.mu.Unlock()
			if got := newChat(t, l, "B"); got == first {
				t.Fatal("a new chat got a number whose table stayed")
			}
			if !exists(table) || !ranTheTool(tool, first) {
				t.Errorf("the table went (%v), or the tool did not run: %q", !exists(table), tool.calls())
			}
			if line := warned(logs); tc.ignores != (line == "") || (!tc.ignores && !strings.Contains(line, "user="+accountName(first))) {
				t.Errorf("the warning is %q, with the tool failing %v", line, !tc.ignores)
			}
		})
	}
}

// The look for a table can be refused too. The tool runs anyway, and the check, which cannot look
// either, keeps the number waiting: it is neither given to the next chat nor retired.
func TestTheToolRunsWhenTheLookForATableIsRefused(t *testing.T) {
	for _, fails := range []bool{false, true} {
		name := "the tool removes it"
		if fails {
			name = "the tool fails"
		}
		t.Run(name, func(t *testing.T) {
			l, _ := onAMacWithLaunchd(t)
			tool := withCronTool(t)
			tool.fails = fails
			logs := captureLogs(t)
			first := newChat(t, l, "A")
			tool.forget()
			table := plantTable(t, first, 0o000)
			if err := l.Remove(t.Context(), "A"); err == nil {
				t.Fatal("a chat was removed although its jobs could not be looked at")
			}
			if !ranTheTool(tool, first) {
				t.Fatalf("the tool did not run when the look was refused: %q", tool.calls())
			}
			if note, ok := readNote(l.layout.clearing(first)); !ok || note.State != stateCouldNotLook || l.layout.isRetired(first) {
				t.Errorf("the number does not wait: %+v (%v), retired %v", note, ok, l.layout.isRetired(first))
			}
			// A refused look is not "there was none": a failure is logged.
			if logged := warned(logs) != ""; logged != fails {
				t.Errorf("logged %v, want %v: %s", logged, fails, logs)
			}
			openTables(t)
			if exists(table) == !fails {
				t.Errorf("the table is there %v, with the tool failing %v", exists(table), fails)
			}
		})
	}
}
