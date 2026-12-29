package machine

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"net"
	"os"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

// listedEntries stands in for the lists of macOS, which only a Mac has: TestAccountsOnARealMac uses
// those. Like chmod, a change reads the whole list and writes it back.
type listedEntries struct {
	mu     sync.Mutex
	lists  map[string][]string
	broken map[string]bool // users that macOS does not know
	stuck  bool            // removing says it worked, and did not
}

func (l *listedEntries) List(_ context.Context, path string) ([]string, error) {
	if _, err := os.Lstat(path); err != nil {
		return nil, err
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	return slices.Clone(l.lists[path]), nil
}

func (l *listedEntries) change(path string, to func([]string) []string) {
	l.mu.Lock()
	was := slices.Clone(l.lists[path])
	l.mu.Unlock()
	time.Sleep(time.Millisecond)
	l.mu.Lock()
	l.lists[path] = to(was)
	l.mu.Unlock()
}

func (l *listedEntries) Add(_ context.Context, path, user, _ string) error {
	if l.broken[user] {
		return errors.New("macOS does not know " + user)
	}
	l.change(path, func(users []string) []string { return append(users, user) })
	return nil
}

func (l *listedEntries) Remove(_ context.Context, path, user, _ string) error {
	if !l.stuck {
		l.change(path, func(users []string) []string {
			return slices.DeleteFunc(users, func(one string) bool { return one == user })
		})
	}
	return nil
}

type accessRig struct {
	access
	lists *listedEntries
}

func newAccessRig(t *testing.T) accessRig {
	t.Helper()
	root, err := os.MkdirTemp("", "sam") // short enough for a socket's path on a Mac
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(root) })
	layout := Layout{Root: root}
	if err := layout.create(); err != nil {
		t.Fatal(err)
	}
	lists := &listedEntries{lists: map[string][]string{}, broken: map[string]bool{}}
	return accessRig{access{layout, lists}, lists}
}

// socket is what a starting service makes: a new file, so without entries.
func (r accessRig) socket(t *testing.T) {
	t.Helper()
	path := r.layout.BrokerSocket()
	_ = os.Remove(path)
	listener, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	delete(r.lists.lists, path)
}

func (r accessRig) want(t *testing.T, when string, folder, socket []string) {
	t.Helper()
	for path, want := range map[string][]string{r.layout.Chats(): folder, r.layout.BrokerSocket(): socket} {
		got := slices.Sorted(slices.Values(r.lists.lists[path]))
		if !slices.Equal(got, want) {
			t.Errorf("%s, %s is open to %v, want %v", when, path, got, want)
		}
	}
}

func mode(t *testing.T, path string) fs.FileMode {
	t.Helper()
	info, err := os.Lstat(path)
	if err != nil {
		t.Fatal(err)
	}
	return info.Mode().Perm()
}

func TestOnlyRunningChatsOfAMacGetToTheirFolderAndSam(t *testing.T) {
	r, ctx := newAccessRig(t), t.Context()
	if err := r.close(ctx, nil); err != nil {
		t.Fatal(err)
	}
	r.socket(t)
	if err := r.openSocket(ctx, nil); err != nil {
		t.Fatal(err)
	}
	if folder, socket := mode(t, r.layout.Chats()), mode(t, r.layout.BrokerSocket()); folder != 0o700 || socket != 0o600 {
		t.Errorf("open to others: folder %o, socket %o", folder, socket)
	}
	for _, number := range []int{0, 1, 0} { // a chat that wakes up starts again
		if err := r.admit(ctx, number); err != nil {
			t.Fatal(err)
		}
	}
	r.want(t, "while two chats run", []string{"_samws0", "_samws1"}, []string{"_samws0", "_samws1"})
	for range 2 { // ending a chat can be repeated
		if err := r.dismiss(ctx, 0); err != nil {
			t.Fatal(err)
		}
	}
	r.want(t, "after one ended", []string{"_samws1"}, []string{"_samws1"})
}

func TestAnUpdatedMacIsClosedAndItsRunningChatsGoOn(t *testing.T) {
	r, ctx := newAccessRig(t), t.Context()
	// As an earlier version left it, with Docker on.
	if err := errors.Join(os.Mkdir(r.layout.Chats(), 0o711), os.Chmod(r.layout.Chats(), 0o711)); err != nil {
		t.Fatal(err)
	}
	docker := accountName(dockerNumber)
	r.lists.lists[r.layout.Chats()] = []string{docker}
	r.lists.broken["_samws5"] = true // must not keep the others out
	if err := r.close(ctx, []int{5, 7}); err != nil {
		t.Fatal(err)
	}
	if got := mode(t, r.layout.Chats()); got != 0o700 {
		t.Errorf("the folder is still open: %o", got)
	}
	r.socket(t)
	if err := r.openSocket(ctx, []int{5, 7}); err != nil {
		t.Fatal(err)
	}
	r.want(t, "after the update", []string{docker, "_samws7"}, []string{"_samws7"})
}

func TestARestartedServiceForgetsChatsThatEnded(t *testing.T) {
	r, ctx := newAccessRig(t), t.Context()
	if err := r.close(ctx, nil); err != nil {
		t.Fatal(err)
	}
	docker := accountName(dockerNumber)
	r.lists.lists[r.layout.Chats()] = []string{docker, "_samws1", "_samws2", "somebody"}
	r.socket(t)
	if err := r.openSocket(ctx, []int{2}); err != nil {
		t.Fatal(err)
	}
	r.want(t, "after the restart", []string{docker, "_samws2", "somebody"}, []string{"_samws2"})
}

func TestAChatThatMacOSHasNoRoomForDoesNotStart(t *testing.T) {
	r, ctx := newAccessRig(t), t.Context()
	if err := r.close(ctx, nil); err != nil {
		t.Fatal(err)
	}
	r.socket(t)
	for number := range aclLimit {
		if err := r.admit(ctx, number); err != nil {
			t.Fatal(err)
		}
	}
	if err := r.admit(ctx, aclLimit); err == nil || !strings.Contains(err.Error(), "as many workspaces at once") {
		t.Errorf("one more: %v", err)
	}
	if got := len(r.lists.lists[r.layout.Chats()]); got != aclLimit {
		t.Errorf("%d entries, want %d", got, aclLimit)
	}
}

func TestAChatWhoseEntryStaysIsNotOver(t *testing.T) {
	r, ctx := newAccessRig(t), t.Context()
	if err := errors.Join(r.close(ctx, nil), r.admit(ctx, 3)); err != nil {
		t.Fatal(err)
	}
	r.lists.stuck = true
	if err := r.dismiss(ctx, 3); err == nil {
		t.Error("the number would go to the next chat")
	}
}

func TestChatsThatStartTogetherAllGetIn(t *testing.T) {
	r, ctx := newAccessRig(t), t.Context()
	if err := r.close(ctx, nil); err != nil {
		t.Fatal(err)
	}
	r.socket(t)
	var starts sync.WaitGroup
	var want []string
	for number := range 9 {
		want = append(want, accountName(number))
		starts.Go(func() {
			if err := r.admit(ctx, number); err != nil {
				t.Error(err)
			}
		})
	}
	starts.Wait()
	r.want(t, "after all started", want, want)
}

func TestWhoMacOSLetsIn(t *testing.T) {
	listing := `drwx------+ 4 root  wheel  128 Dec 29 09:11 /opt/sam/chats
 0: user:_samws3 allow search
 1: user:_samws1001 inherited allow list,search,readattr,readextattr,readsecurity
 2: group:staff allow search
 3: user:_samws4 deny search
 10: user:_samws12 allow search`
	if got := fmt.Sprint(allowedUsers(listing)); got != "[_samws3 _samws1001 _samws12]" {
		t.Error(got)
	}
	if got := fmt.Sprint(runningNumbers(map[int]bool{0: true, 2: true, 12: true}, "    0\n 5200\n 5212\n 5207\n 52020\n")); got != "[0 12]" {
		t.Error(got)
	}
}
