package machine

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base32"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"time"
)

// lockSetup is one run of `machine lock`. The person types its code into SAM's page, and the page
// never sends it: it only signs the new passkey with it. So neither SAM's database nor somebody who
// got into the account can put another passkey here.
type lockSetup struct{ code string }

func newLockSetup() (lockSetup, error) {
	raw := make([]byte, 10) // 80 bits
	if _, err := rand.Read(raw); err != nil {
		return lockSetup{}, err
	}
	return lockSetup{base32.NewEncoding("0123456789ABCDEFGHJKMNPQRSTVWXYZ").EncodeToString(raw)}, nil
}

func (s lockSetup) shown() string {
	return strings.Join([]string{s.code[:4], s.code[4:8], s.code[8:12], s.code[12:]}, "-")
}

func (s lockSetup) mac(parts ...string) string {
	mac := hmac.New(sha256.New, []byte(s.code))
	mac.Write([]byte(strings.Join(parts, "\n")))
	return hex.EncodeToString(mac.Sum(nil))
}

// id lets SAM find this setup, and refuse a mistyped code at once.
func (s lockSetup) id() string { return s.mac("sam-machine-lock-id-v1") }

// lockAnswer is the new passkey, as the page made it.
type lockAnswer struct {
	PasskeyID string `json:"passkeyId"`
	PublicKey string `json:"publicKey"`
	Algorithm int    `json:"algorithm"`
	Name      string `json:"name"`
	MAC       string `json:"mac"`
}

func (s lockSetup) accept(nodeID string, answer lockAnswer) (lockPasskey, error) {
	key := lockPasskey{ID: answer.PasskeyID, PublicKey: answer.PublicKey, Algorithm: answer.Algorithm, Name: answer.Name, AddedAt: time.Now().UTC()}
	want := s.mac("sam-machine-lock-passkey-v1", nodeID, key.ID, key.PublicKey, fmt.Sprint(key.Algorithm), key.Name)
	if !hmac.Equal([]byte(want), []byte(answer.MAC)) {
		return lockPasskey{}, errors.New("this passkey was not made with the code shown here, so it was refused")
	}
	if key.ID == "" || key.Name == "" || len(key.Name) > 4*maxPasskeyName {
		return lockPasskey{}, errors.New("SAM's page sent an incomplete passkey")
	}
	_, err := key.public()
	return key, err
}

// lockMachine adds a passkey. With the first one the lock is on.
func lockMachine(ctx context.Context, layout Layout, system string, out io.Writer) error {
	if len(toolUpdaters[system]) == 0 {
		return errors.New("SAM updates no tools on this machine, so there is nothing to lock")
	}
	id, err := layout.loadIdentity()
	if err != nil {
		return fmt.Errorf("this machine is not registered: %w", err)
	}
	app, err := appHost(id.ControlPlaneURL)
	if err != nil {
		return err
	}
	before, err := layout.lockWithRoom()
	if err != nil {
		return err
	}
	if err := layout.staysLocked(ctx); err != nil {
		return err
	}
	setup, err := newLockSetup()
	if err != nil {
		return err
	}
	cp := newControlPlane(layout, id)
	path := "/api/machines/" + url.PathEscape(id.NodeID) + "/lock-setup"
	ask := func(start bool) (*lockAnswer, error) {
		var reply struct {
			Answer *lockAnswer `json:"answer"`
		}
		err := cp.post(ctx, path, id.MachineKey, map[string]any{"id": setup.id(), "start": start}, &reply)
		return reply.Answer, err
	}
	answer, err := ask(true)
	if err != nil {
		return lockSetupRefused(err)
	}
	fmt.Fprintf(out, "sam: open https://%s/nodes/%s and choose \"Add a passkey\" under \"Your tools\".\nsam: enter this code there: %s\nsam: waiting...\n",
		app, url.PathEscape(id.NodeID), setup.shown())
	// SAM says when the code runs out. The clock here may be wrong.
	for heard := time.Now(); answer == nil; {
		pause(ctx, lockSetupInterval)
		if ctx.Err() != nil {
			return ctx.Err()
		}
		var refused *statusError
		if answer, err = ask(false); err == nil {
			heard = time.Now()
		} else if errors.As(err, &refused) && refused.status/100 == 4 && refused.status != http.StatusTooManyRequests {
			return errors.New("the code ran out, or this command was started again. Nothing was changed")
		} else if time.Since(heard) > lockSetupPatience {
			return fmt.Errorf("SAM does not answer any more. Nothing was changed: %w", err)
		}
	}
	key, err := setup.accept(id.NodeID, *answer)
	if err != nil {
		return fmt.Errorf("%w. Nothing was changed", err)
	}
	var lock *machineLock
	if err := layout.changeLock(func() (err error) {
		// Look again: both may have changed while this waited.
		if err := layout.staysLocked(ctx); err != nil {
			return err
		}
		if lock, err = layout.lockWithRoom(); err != nil {
			return err
		}
		// Whoever took the lock off meanwhile must not find it on again.
		if len(before.Passkeys) > 0 && !lock.has(before.Passkeys[0].ID) {
			return errors.New("the lock was removed while this waited. Nothing was changed. Run this again if you want a new lock")
		}
		if lock.has(key.ID) {
			return errors.New("this machine has that passkey already")
		}
		lock.Passkeys = append(lock.Passkeys, key)
		return writeJSONFile(layout.lock(), lock)
	}); err != nil {
		return err
	}
	fmt.Fprintf(out, "sam: done. An update of your tools from SAM now needs a passkey that this machine checks itself: %s\n", lock.names())
	fmt.Fprintf(out, "sam: if you lose it, run this here: sudo %s machine %s\n", layout.Binary(), unlockCommand)
	tellLock(ctx, layout, cp, system, setup.id(), out)
	return nil
}

// lockWithRoom returns the lock if it can take another passkey. Without a lock it is an empty one.
func (l Layout) lockWithRoom() (*machineLock, error) {
	lock, err := l.readLock()
	if err != nil {
		return nil, fmt.Errorf("%w. Remove it with `sudo %s machine %s`, then start again", err, l.Binary(), unlockCommand)
	}
	if lock == nil {
		return &machineLock{}, nil
	}
	if len(lock.Passkeys) >= maxLockPasskeys {
		return nil, fmt.Errorf("this machine has %d passkeys already, which is the most", maxLockPasskeys)
	}
	return lock, nil
}

// lockSetupRefused says in SAM's own words why it starts no set-up.
func lockSetupRefused(err error) error {
	var refused *statusError
	var said struct {
		Message string `json:"message"`
	}
	if errors.As(err, &refused) && json.Unmarshal([]byte(refused.body), &said) == nil && said.Message != "" {
		return fmt.Errorf("SAM refused: %q", said.Message) // quoted, as it goes to root's terminal
	}
	return fmt.Errorf("SAM did not answer: %w", err)
}

func (lock *machineLock) has(id string) bool {
	return slices.ContainsFunc(lock.Passkeys, func(known lockPasskey) bool { return known.ID == id })
}

func (lock *machineLock) names() string {
	names := make([]string, 0, len(lock.Passkeys))
	for _, key := range lock.Passkeys {
		names = append(names, fmt.Sprintf("%q", key.Name))
	}
	return strings.Join(names, ", ")
}

// unlockMachine removes the lock with all its passkeys, also one that cannot be read.
func unlockMachine(ctx context.Context, layout Layout, system string, out io.Writer) error {
	if !exists(layout.lock()) {
		fmt.Fprintln(out, "sam: this machine has no lock.")
		return nil
	}
	if err := layout.changeLock(func() error {
		return errors.Join(os.RemoveAll(layout.lock()), os.RemoveAll(layout.lockNonces()))
	}); err != nil {
		return err
	}
	fmt.Fprintln(out, "sam: the lock is off. Delete its passkey in your password manager too, it opens nothing any more.")
	if id, err := layout.loadIdentity(); err == nil {
		tellLock(ctx, layout, newControlPlane(layout, id), system, "", out)
	}
	return nil
}

// tellLock only makes the page right at once. The service tells SAM as well, every few minutes.
// It also ends the set-up in SAM, or every set-up if it names none.
func tellLock(ctx context.Context, layout Layout, cp *controlPlane, system, setupID string, out io.Writer) {
	report := map[string]any{"lock": layout.reportLock(system)}
	if setupID != "" {
		report["setupId"] = setupID
	}
	path := "/api/machines/" + url.PathEscape(cp.id.NodeID) + "/lock"
	if err := cp.post(ctx, path, cp.id.MachineKey, report, nil); err != nil {
		fmt.Fprintln(out, "sam: SAM's page shows this in a few minutes.")
	}
}

// keepsLock refuses a version of this program that does not know the lock, and so would open it.
func (l Layout) keepsLock(ctx context.Context, next string) error {
	if !exists(l.lock()) || knowsLock(ctx, next) {
		return nil
	}
	return errors.New("it does not know the lock of this machine")
}

func knowsLock(ctx context.Context, program string) bool {
	answer, err := output(ctx, program, "machine", lockCheckCommand)
	version, _ := strconv.Atoi(answer)
	return err == nil && version >= lockVersion
}

// staysLocked refuses a new lock while the service may still turn into a version that would ignore it:
// right after an update the version before it can come back (undoUpdate).
func (l Layout) staysLocked(ctx context.Context) error {
	for _, program := range []string{l.Binary(), l.previousBinary()} {
		if exists(program) && !knowsLock(ctx, program) {
			return errors.New("SAM's program on this machine is being updated. Try again in 10 minutes")
		}
	}
	return nil
}

func asRoot(user int, run func() error) error {
	if user != 0 {
		return errors.New("run this with sudo: only an administrator of this machine may change its lock")
	}
	return run()
}

func lockHere(ctx context.Context, layout Layout) error {
	return asRoot(os.Geteuid(), func() error { return lockMachine(ctx, layout, runtime.GOOS, os.Stdout) })
}

func unlockHere(ctx context.Context, layout Layout) error {
	return asRoot(os.Geteuid(), func() error { return unlockMachine(ctx, layout, runtime.GOOS, os.Stdout) })
}
