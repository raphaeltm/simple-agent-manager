package machine

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/samtools"
	"github.com/workspace/vm-agent/internal/sysinfo"
)

// macLauncher gives slots their folders as on a Mac, and has a stand-in for the processes.
type macLauncher struct {
	*stubLauncher
	accounts accountLauncher
}

func (l macLauncher) Prepare(ctx context.Context, dir string) (place, error) {
	at, err := l.accounts.Prepare(ctx, dir)
	at.UserID = os.Getuid() // a test cannot give files away
	return at, err
}

func (l macLauncher) Namespace(ctx context.Context, id string) (samtools.ContainerNamespace, error) {
	if l.changeNamespace != nil {
		l.changeNamespace(id) // as the stand-in does, so a test can act while a listener opens
	}
	return l.accounts.Namespace(ctx, id)
}

func (l macLauncher) SamToolsPorts(id string) ([]int, error)  { return l.accounts.SamToolsPorts(id) }
func (l macLauncher) ReloadSamToolsRules(ctx context.Context) { l.accounts.ReloadSamToolsRules(ctx) }
func (l macLauncher) SamToolsProbes() []int                   { return l.accounts.SamToolsProbes() }
func (l macLauncher) SamToolsNeedsStandIn() bool              { return l.accounts.SamToolsNeedsStandIn() }
func (l macLauncher) CarriesAIRoute() bool                    { return l.accounts.CarriesAIRoute() }

// SamToolsPortHolder answers what the test set, as lsof would on a Mac.
func (l macLauncher) SamToolsPortHolder(context.Context, int) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.holder == 0 {
		return 0, errors.New("no listening program found")
	}
	return l.holder, nil
}

func newMacRig(t *testing.T) *rig {
	layout := Layout{Root: t.TempDir()}
	if err := errors.Join(layout.create(), os.Mkdir(layout.Chats(), 0o711)); err != nil {
		t.Fatal(err)
	}
	return newRigAt(t, macLauncher{&stubLauncher{servers: map[string]*httptest.Server{}}, accountLauncher{layout}}, layout)
}

func TestAMacChatKeepsItsFolderUserAndPortsWhenItWakes(t *testing.T) {
	r := newMacRig(t)
	accounts := accountLauncher{r.layout}
	r.asleep(t, "WS1")
	before, err := accounts.Prepare(t.Context(), r.layout.SlotDir("WS1"))
	if err != nil {
		t.Fatal(err)
	}
	r.create(t, "OTHER")
	r.runs(t, "OTHER")
	r.wake(t, "WS2", "WS1", "proj-WS1")
	r.runs(t, "WS2")
	after, err := accounts.Prepare(t.Context(), r.layout.SlotDir("WS2"))
	if err != nil || after.Dir != before.Dir || after.UserID != before.UserID || after.Ports != before.Ports || !slices.Equal(after.Env, before.Env) {
		t.Errorf("before %+v, after %+v, %v", before, after, err)
	}
	if !r.has("WS2", "work/node_modules/big") {
		t.Error("the files are gone")
	}
	other, err := accounts.Prepare(t.Context(), r.layout.SlotDir("OTHER"))
	if err != nil || other.Dir == after.Dir || other.UserID == after.UserID || other.Ports.Broker == after.Ports.Agent || other.Ports.Agent == after.Ports.Broker {
		t.Errorf("two chats share something: %+v %+v %v", other, after, err)
	}
	// The new workspace never slept, so its files go back to the sleeping chat, until that ends too.
	if status := r.remove(t, "WS2"); status != http.StatusOK || !r.has("WS1", "work/node_modules/big") || exists(r.layout.SlotDir("WS2")) {
		t.Errorf("delete the new workspace: %d", status)
	}
	if status := r.remove(t, "WS1"); status != http.StatusOK || exists(after.Dir) || exists(r.layout.SlotDir("WS1")) {
		t.Errorf("delete the chat: %d, folder left: %v", status, exists(after.Dir))
	}
	if !exists(other.Dir) {
		t.Error("deleting one chat deleted another")
	}
	r.create(t, "WS3")
	r.runs(t, "WS3")
	if next, err := accounts.Prepare(t.Context(), r.layout.SlotDir("WS3")); err != nil || next.Dir != after.Dir {
		t.Errorf("a free number is not used again: %+v %v", next, err)
	}
}

func TestHomeFoldersOpenToEveryoneAreFound(t *testing.T) {
	users := t.TempDir()
	for name, mode := range map[string]os.FileMode{"closed": 0o750, "listed": 0o754, "entered": 0o711, "older": 0o755, "Shared": 0o777} {
		if err := errors.Join(os.Mkdir(filepath.Join(users, name), 0o700), os.Chmod(filepath.Join(users, name), mode)); err != nil {
			t.Fatal(err)
		}
	}
	if err := errors.Join(os.WriteFile(filepath.Join(users, ".localized"), nil, 0o644), os.Symlink(users, filepath.Join(users, "link"))); err != nil {
		t.Fatal(err)
	}
	want := []string{filepath.Join(users, "entered"), filepath.Join(users, "listed"), filepath.Join(users, "older")}
	if got := openHomes(users); !slices.Equal(got, want) {
		t.Errorf("found %v, want %v", got, want)
	}
}

func TestSleepingFilesOfAMacAreCounted(t *testing.T) {
	r := newMacRig(t)
	r.asleep(t, "WS1")
	r.slots.tidy(t.Context(), keptRules{Days: 7})
	if kept := r.slots.kept(); len(kept) != 1 || kept[0].Bytes < 512 {
		t.Errorf("%+v", kept)
	}
}

func TestWhatMacOSGuardsStopsNoCleanUp(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("nothing is guarded from root here")
	}
	r := newMacRig(t)
	r.create(t, "WS1")
	r.runs(t, "WS1")
	r.put(t, "WS1", "home/Library/Caches/guarded/x", "home/Library/Developer/CoreSimulator/device", "home/.cache/x", "work/mine")
	guarded := filepath.Join(r.layout.SlotDir("WS1"), "home/Library/Caches/guarded")
	if err := os.Chmod(guarded, 0); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(filepath.Join(r.layout.Chats(), "0/home/Library/Caches/guarded"), 0o700) })
	r.sleep(t, "WS1")
	r.slots.tidy(t.Context(), keptRules{Days: 7})
	if kept := r.slots.kept(); len(kept) != 1 || kept[0].Bytes < 512 {
		t.Errorf("not counted: %+v", kept)
	}
	r.slots.dropCaches(t.Context(), r.slots.sleeping("WS1"))
	if r.has("WS1", "home/Library/Developer/CoreSimulator") || r.has("WS1", "home/.cache") || !r.has("WS1", "work/mine") {
		t.Error("caches are left, or more than caches is gone")
	}
}

func TestNothingOfAChatStaysThatCouldBeDeleted(t *testing.T) {
	refused := errors.New("refused")
	for _, file := range []string{"home/Library/Preferences/x", "home/Library/x", "home/x", "home/Pictures/x", "work/x", "x"} {
		folder := t.TempDir()
		path := filepath.Join(folder, file)
		if err := errors.Join(os.MkdirAll(filepath.Dir(path), 0o700), os.WriteFile(path, nil, 0o600)); err != nil {
			t.Fatal(err)
		}
		if err := onlyGuardedLeft(folder, refused); !errors.Is(err, refused) {
			t.Errorf("%s: %v", file, err)
		}
	}
	// macOS closes some files and folders to a service.
	for name, stays := range map[string]bool{"home/Library/Preferences": true, "home/Library/Containers/app/x.plist": true,
		"home/Pictures": false, "home/x.plist": false} {
		if os.Geteuid() == 0 {
			break // nothing is closed to root here
		}
		chat := t.TempDir()
		closed := filepath.Join(chat, name)
		err := os.MkdirAll(filepath.Dir(closed), 0o700)
		if filepath.Ext(name) == "" {
			err = errors.Join(err, os.Mkdir(closed, 0o700))
		} else {
			err = errors.Join(err, os.WriteFile(closed, nil, 0o600))
		}
		if err := errors.Join(err, os.Chmod(closed, 0)); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(closed, 0o700) })
		if err := onlyGuardedLeft(chat, refused); (err == nil) != stays {
			t.Errorf("a closed %s: %v", name, err)
		}
	}
	empty := t.TempDir()
	if err := errors.Join(os.MkdirAll(filepath.Join(empty, "home", "Pictures"), 0o700), onlyGuardedLeft(empty, refused)); err != nil {
		t.Errorf("an empty folder of the home: %v", err)
	}
	if os.Mkdir(filepath.Join(empty, "work"), 0o700) != nil || onlyGuardedLeft(empty, refused) == nil {
		t.Error("a folder outside the home was tolerated")
	}
	// The chat may have put a link there.
	folder := t.TempDir()
	if err := errors.Join(os.Mkdir(filepath.Join(folder, "home"), 0o700), os.Symlink("/etc", filepath.Join(folder, "home", "Library"))); err != nil {
		t.Fatal(err)
	}
	if onlyGuardedLeft(folder, refused) == nil {
		t.Error("a link was taken for the folder")
	}
}

func TestAMacWorkspaceIsNotFoundOutsideTheChatsFolder(t *testing.T) {
	r := newMacRig(t)
	accounts := accountLauncher{r.layout}
	for _, target := range []string{"/etc", filepath.Join(r.layout.Chats(), "-1"), filepath.Join(r.layout.Chats(), strconv.Itoa(accountLimit))} {
		link := r.layout.SlotDir("ODD")
		if err := os.Symlink(target, link); err != nil {
			t.Fatal(err)
		}
		if at, err := accounts.Prepare(t.Context(), link); err == nil {
			t.Errorf("%s accepted: %+v", target, at)
		}
		_ = os.Remove(link)
	}
}

func TestAMacReportsItsLoadAndMemory(t *testing.T) {
	answers := map[string]string{"vm.loadavg": "{ 74.68 43.47 19.49 }", "%cpu=": " 101.5\n  0.0\n 48,5\n", "hw.memsize": "17179869184",
		"kern.boottime": "{ sec = 1798300000, usec = 5 } Sat Dec 26 15:46:40 2026"}
	ask := func(name string, args ...string) (string, error) {
		if strings.HasSuffix(name, "memory_pressure") {
			return "The system has 17179869184 (1048576 pages with a page size of 16384).\nSystem-wide memory free percentage: 75%", nil
		}
		return answers[args[len(args)-1]], nil
	}
	read := func(path string) (string, error) { return macSystemFile(path, ask) }
	metrics, err := sysinfo.NewCollector(sysinfo.CollectorConfig{ReadFileFunc: read}).CollectQuick()
	if err != nil || metrics.CPULoadAvg1 != 1.5 || metrics.MemoryPercent != 25 {
		t.Errorf("%+v %v", metrics, err)
	}
	info, err := read("/proc/meminfo")
	if total := sysinfo.ParseMemInfo(info).TotalBytes; err != nil || total != 17179869184 {
		t.Errorf("memory: %d %v", total, err)
	}
	if uptime, err := read("/proc/uptime"); err != nil || sysinfo.ParseUptime(uptime).Seconds <= 0 {
		t.Errorf("uptime: %q %v", uptime, err)
	}
	if _, err := read("/proc/net/dev"); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("a file a Mac has nothing for: %v", err)
	}
}

func TestTheTunnelConnectorOfAMacComesInAnArchive(t *testing.T) {
	archive := func(name string) []byte {
		var out bytes.Buffer
		zipped := gzip.NewWriter(&out)
		files := tar.NewWriter(zipped)
		if err := errors.Join(files.WriteHeader(&tar.Header{Name: name, Mode: 0o755, Size: 7, Typeflag: tar.TypeReg}),
			func() error { _, err := files.Write([]byte("program")); return err }(), files.Close(), zipped.Close()); err != nil {
			t.Fatal(err)
		}
		return out.Bytes()
	}
	for name, works := range map[string]bool{"cloudflared": true, "something-else": false} {
		layout := Layout{Root: t.TempDir()}
		if err := layout.create(); err != nil {
			t.Fatal(err)
		}
		content := archive(name)
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write(content) }))
		defer server.Close()
		sum := sha256.Sum256(content)
		err := layout.installConnector(context.Background(), Connector{URL: server.URL + "/cloudflared-darwin-arm64.tgz", SHA256: hex.EncodeToString(sum[:])})
		got, _ := os.ReadFile(layout.Cloudflared())
		if (err == nil) != works || (string(got) == "program") != works {
			t.Errorf("%s: %v, installed %q", name, err, got)
		}
		info, err := os.Stat(layout.Cloudflared())
		if works && (err != nil || info.Mode().Perm() != 0o755) {
			t.Errorf("mode %v %v", info, err)
		}
		if files, _ := os.ReadDir(layout.State()); len(files) != 1 {
			t.Errorf("left behind: %v", files)
		}
	}
}

func TestTheConnectorEndsWithTheSupervisor(t *testing.T) {
	// The supervisor ended, however it did: the other end of the connector's input is closed.
	cmd := exec.Command("/bin/sh", "-c", endWithInput, "sh", "/bin/sleep", "60")
	input, err := cmd.StdinPipe()
	if err != nil || cmd.Start() != nil {
		t.Fatal(err)
	}
	ended := make(chan error, 1)
	go func() { ended <- cmd.Wait() }()
	select {
	case err := <-ended:
		t.Fatalf("it did not even run: %v", err)
	case <-time.After(300 * time.Millisecond):
	}
	_ = input.Close()
	select {
	case <-ended:
	case <-time.After(10 * time.Second):
		_ = cmd.Process.Kill()
		t.Error("it goes on without the supervisor")
	}
	// It ended by itself, which the supervisor must notice.
	cmd, err = connector(t.Context(), "darwin", "/bin/sh", "-c", "echo $1; exit 3", "sh", "a b")
	if err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	cmd.Stdout = &out
	var exit *exec.ExitError
	if err := cmd.Run(); !errors.As(err, &exit) || exit.ExitCode() != 3 || out.String() != "a b\n" {
		t.Errorf("%v, %q", err, out.String())
	}
}

func TestAFolderSwappedForSomethingElseIsNotGivenAway(t *testing.T) {
	dir := t.TempDir()
	file, link := filepath.Join(dir, "file"), filepath.Join(dir, "link")
	if err := errors.Join(os.WriteFile(file, nil, 0o600), os.Symlink("/etc", link)); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{file, link} {
		// Nobody but root may give away files, so to try would fail here.
		if err := giveFolder(path, os.Getuid()+1); err != nil {
			t.Errorf("%s: %v", path, err)
		}
	}
	if err := giveFolder(dir, os.Getuid()); err != nil {
		t.Error(err)
	}
	if os.Getuid() != 0 && giveFolder(dir, os.Getuid()+1) == nil {
		t.Error("a folder was not given to its user")
	}
}

// A crash can come between any two steps of a deletion, so the link alone says which numbers are taken.
func TestAChatHasItsNumberForAsLongAsItsLink(t *testing.T) {
	layout := Layout{Root: t.TempDir()}
	a := accountLauncher{layout: layout}
	if err := errors.Join(os.MkdirAll(layout.Slots(), 0o755), os.MkdirAll(layout.Chats(), 0o755)); err != nil {
		t.Fatal(err)
	}
	claim := func(id string) int {
		t.Helper()
		number, _, err := a.claim(layout.SlotDir(id), nil, true)
		if err != nil {
			t.Fatal(err)
		}
		return number
	}
	first, second := claim("A"), claim("B")
	if first == second {
		t.Fatalf("two chats have number %d", first)
	}
	// The files are gone, the link not yet.
	if err := os.RemoveAll(filepath.Join(layout.Chats(), strconv.Itoa(first))); err != nil {
		t.Fatal(err)
	}
	if got := claim("C"); got == first || got == second {
		t.Errorf("a new chat got number %d of another", got)
	}
	if err := os.Remove(layout.SlotDir("A")); err != nil {
		t.Fatal(err)
	}
	if got := claim("D"); got != first {
		t.Errorf("a new chat got number %d, although %d is free", got, first)
	}
	// A link that says nothing could be anybody's.
	if err := os.Symlink("elsewhere", layout.SlotDir("E")); err != nil {
		t.Fatal(err)
	}
	if number, _, err := a.claim(layout.SlotDir("F"), nil, true); err == nil {
		t.Errorf("a new chat got number %d beside a broken link", number)
	}
}

func TestNumbersStayApartWhileChatsMove(t *testing.T) {
	layout := Layout{Root: t.TempDir()}
	a := accountLauncher{layout: layout}
	if err := errors.Join(os.MkdirAll(layout.Slots(), 0o755), os.MkdirAll(layout.Chats(), 0o755)); err != nil {
		t.Fatal(err)
	}
	var all sync.WaitGroup
	for i := range 30 {
		all.Go(func() {
			id := "CHAT" + strconv.Itoa(i)
			if _, _, err := a.claim(layout.SlotDir(id), nil, true); err != nil {
				t.Error(err)
			}
			for n := range 20 { // as when a chat wakes in a new workspace
				next := "CHAT" + strconv.Itoa(i) + "-" + strconv.Itoa(n)
				if err := layout.moveSlotDir(id, next); err != nil {
					t.Error(err)
				}
				id = next
			}
		})
	}
	all.Wait()
	entries, err := os.ReadDir(layout.Slots())
	if err != nil || len(entries) != 30 {
		t.Fatalf("%d chats (%v)", len(entries), err)
	}
	taken := map[int]string{}
	for _, entry := range entries {
		number, err := a.number(layout.SlotDir(entry.Name()))
		if err != nil {
			t.Fatal(err)
		}
		if other := taken[number]; other != "" {
			t.Errorf("%s and %s both have number %d", other, entry.Name(), number)
		}
		taken[number] = entry.Name()
	}
}
