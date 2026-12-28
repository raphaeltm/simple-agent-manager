package machine

import (
	"bytes"
	"context"
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/hmac"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base32"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"syscall"
	"time"
)

// The lock is for people who want updates of their tools to need more than SAM's word: a passkey that
// this machine checks itself. SAM passes signatures on, and can neither make one nor change who may.
// Only root on this machine can: `machine lock` adds a passkey, `machine unlock` removes them all.

const (
	lockCommand   = "lock"
	unlockCommand = "unlock"
	// lockCheckCommand answers lockVersion. A version of this program that does not would ignore the lock.
	lockCheckCommand = "lock-version"
	lockVersion      = "1"

	maxLockPasskeys = 5
	maxPasskeyName  = 64
	// A signature counts for one nonce. The one before still counts, for a person who had the page open.
	lockNonceLife = 30 * time.Minute

	algorithmES256 = -7
	algorithmRS256 = -257
)

// lockSetupInterval is how often the command asks whether the page has an answer, and lockSetupPatience
// how long it does that without hearing from SAM. A test is faster. Both are fixed on purpose, like the
// numbers above: SAM must not be able to change how the lock works.
var (
	lockSetupInterval = 3 * time.Second
	lockSetupPatience = 5 * time.Minute
)

var errLockBroken = errors.New("the lock of this machine cannot be read")

// lockPasskey is the public half of a passkey. It is no secret.
type lockPasskey struct {
	ID        string    `json:"id"`        // of the credential, base64url
	PublicKey string    `json:"publicKey"` // SubjectPublicKeyInfo, base64url
	Algorithm int       `json:"algorithm"` // COSE
	Name      string    `json:"name"`
	AddedAt   time.Time `json:"addedAt"`
}

// machineLock is on as long as its file is there.
type machineLock struct {
	Passkeys []lockPasskey `json:"passkeys"`
}

type lockNonces struct {
	Current   string    `json:"current"`
	Previous  string    `json:"previous,omitempty"`
	ChangedAt time.Time `json:"changedAt"`
}

// lockReport is what SAM's page shows and needs to ask for a signature.
type lockReport struct {
	State    string              `json:"state"` // off, on, broken
	Passkeys []lockReportPasskey `json:"passkeys,omitempty"`
	Nonce    string              `json:"nonce,omitempty"`
}

type lockReportPasskey struct {
	ID      string    `json:"id"`
	Name    string    `json:"name"`
	AddedAt time.Time `json:"addedAt"`
}

// lockSignature is what the browser got from the passkey, each part base64url.
type lockSignature struct {
	PasskeyID         string `json:"passkeyId"`
	AuthenticatorData string `json:"authenticatorData"`
	ClientData        string `json:"clientData"`
	Signature         string `json:"signature"`
}

func (l Layout) lock() string       { return filepath.Join(l.State(), "lock.json") }
func (l Layout) lockNonces() string { return filepath.Join(l.State(), "lock-nonces.json") }

// changeLock runs one change of the lock or its nonces at a time. The service and the commands are
// different processes.
func (l Layout) changeLock(change func() error) error {
	held, err := os.OpenFile(filepath.Join(l.State(), "lock.held"), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return err
	}
	defer held.Close() // which also lets the next one in
	if err := syscall.Flock(int(held.Fd()), syscall.LOCK_EX); err != nil {
		return err
	}
	if err := change(); err != nil {
		return err
	}
	// Only then does the change outlive a power cut: a used signature must not count again.
	dir, err := os.Open(l.State())
	if err != nil {
		return err
	}
	defer dir.Close()
	return dir.Sync()
}

// readLock returns nil if this machine has no lock. A lock that cannot be read is not the same: with
// it, nothing may be updated.
func (l Layout) readLock() (*machineLock, error) {
	var lock machineLock
	err := readJSON(l.lock(), &lock)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil || len(lock.Passkeys) == 0 {
		return nil, errors.Join(errLockBroken, err)
	}
	return &lock, nil
}

// reportLock returns nil where SAM updates nothing, so that there is nothing to lock.
func (l Layout) reportLock(system string) *lockReport {
	if len(toolUpdaters[system]) == 0 {
		return nil
	}
	lock, err := l.readLock()
	if err != nil {
		return &lockReport{State: "broken"}
	}
	if lock == nil {
		return &lockReport{State: "off"}
	}
	report := &lockReport{State: "on"}
	if err := l.changeLock(func() error {
		nonces, err := l.freshNonces()
		if err == nil {
			report.Nonce = nonces.Current
		}
		return err
	}); err != nil { // a full disk: the lock holds, only nothing can be signed now
		slog.Error("machine: the lock cannot ask for a signature", "error", err)
		report.Nonce = ""
	}
	for _, key := range lock.Passkeys {
		report.Passkeys = append(report.Passkeys, lockReportPasskey{key.ID, key.Name, key.AddedAt})
	}
	return report
}

func (l Layout) freshNonces() (lockNonces, error) {
	var nonces lockNonces
	if err := readJSON(l.lockNonces(), &nonces); err == nil && nonces.Current != "" {
		if age := time.Since(nonces.ChangedAt); age >= 0 && age < lockNonceLife {
			return nonces, nil
		}
	}
	// After a long time offline the one before is old as well.
	if time.Since(nonces.ChangedAt) > 2*lockNonceLife {
		nonces.Current = ""
	}
	return l.writeNonces(nonces.Current)
}

func (l Layout) writeNonces(previous string) (lockNonces, error) {
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		return lockNonces{}, err
	}
	nonces := lockNonces{Current: base64.RawURLEncoding.EncodeToString(raw), Previous: previous, ChangedAt: time.Now().UTC()}
	return nonces, writeJSONFile(l.lockNonces(), nonces)
}

// openLock decides whether an update may run here. A signature opens the lock once.
func (l Layout) openLock(id *Identity, tool string, signature *lockSignature) error {
	lock, err := l.readLock()
	if err != nil || lock == nil {
		return err
	}
	return l.changeLock(func() error { return l.useSignature(lock, id, tool, signature) })
}

func (l Layout) useSignature(lock *machineLock, id *Identity, tool string, signature *lockSignature) error {
	if signature == nil {
		return errors.New("the request has no signature")
	}
	at := slices.IndexFunc(lock.Passkeys, func(key lockPasskey) bool { return key.ID == signature.PasskeyID })
	if at < 0 {
		return errors.New("the signature is from a passkey that this machine does not know")
	}
	app, err := appHost(id.ControlPlaneURL)
	if err != nil {
		return err
	}
	var nonces lockNonces
	if err := readJSON(l.lockNonces(), &nonces); err != nil {
		return fmt.Errorf("no signature was asked for: %w", err)
	}
	if time.Since(nonces.ChangedAt) > 2*lockNonceLife {
		return errors.New("the signature is too old")
	}
	err = errors.New("no signature was asked for")
	for _, nonce := range []string{nonces.Current, nonces.Previous} {
		if nonce == "" {
			continue
		}
		if err = lock.Passkeys[at].verify(app, lockChallenge(id.NodeID, tool, nonce), signature); err == nil {
			// Used up before anything happens: it must not count again after a power cut.
			_, err = l.writeNonces("")
			return err
		}
	}
	return err
}

// lockChallenge is what the passkey signs: this one tool, on this machine, now. The page makes the same
// (apps/web/src/lib/machine-lock.ts).
func lockChallenge(nodeID, tool, nonce string) string {
	return strings.Join([]string{"sam-machine-update-v1", nodeID, tool, nonce}, "\n")
}

// appHost is where SAM's page is, by the address that this machine was registered with. The browser
// puts it into every signature, so a page elsewhere cannot get one that counts here.
func appHost(controlPlaneURL string) (string, error) {
	parsed, err := url.Parse(controlPlaneURL)
	if err != nil {
		return "", err
	}
	domain, ok := strings.CutPrefix(parsed.Host, "api.")
	if !ok || domain == "" || parsed.Scheme != "https" {
		return "", fmt.Errorf("no page is known for %q", controlPlaneURL)
	}
	return "app." + domain, nil
}

const (
	flagUserPresent  = 1 << 0
	flagUserVerified = 1 << 2
)

// verify checks an assertion as WebAuthn describes it (https://www.w3.org/TR/webauthn-3/, 7.2).
func (key lockPasskey) verify(app, challenge string, signed *lockSignature) error {
	decode := base64.RawURLEncoding.DecodeString
	authenticator, authErr := decode(signed.AuthenticatorData)
	client, clientErr := decode(signed.ClientData)
	signature, sigErr := decode(signed.Signature)
	if err := errors.Join(authErr, clientErr, sigErr); err != nil {
		return err
	}
	var said struct {
		Type        string `json:"type"`
		Challenge   string `json:"challenge"`
		Origin      string `json:"origin"`
		CrossOrigin bool   `json:"crossOrigin"`
	}
	if err := json.Unmarshal(client, &said); err != nil {
		return err
	}
	site := sha256.Sum256([]byte(app))
	switch {
	case said.Type != "webauthn.get":
		return errors.New("this is no signature for an approval")
	case said.Origin != "https://"+app || said.CrossOrigin:
		return errors.New("the signature was made on another site")
	case said.Challenge != base64.RawURLEncoding.EncodeToString([]byte(challenge)):
		return errors.New("the signature is for something else, or was used already")
	case len(authenticator) < 37 || !bytes.Equal(authenticator[:32], site[:]):
		return errors.New("the passkey belongs to another site")
	case authenticator[32]&flagUserPresent == 0 || authenticator[32]&flagUserVerified == 0:
		return errors.New("the passkey did not check who used it")
	}
	public, err := key.public()
	if err != nil {
		return err
	}
	hash := sha256.Sum256(client)
	digest := sha256.Sum256(append(slices.Clone(authenticator), hash[:]...))
	valid := false
	switch public := public.(type) {
	case *ecdsa.PublicKey:
		valid = ecdsa.VerifyASN1(public, digest[:], signature)
	case *rsa.PublicKey:
		valid = rsa.VerifyPKCS1v15(public, crypto.SHA256, digest[:], signature) == nil
	}
	if !valid {
		return errors.New("the signature is wrong")
	}
	return nil
}

// public reads the key, and refuses one of a kind that verify does not know.
func (key lockPasskey) public() (any, error) {
	der, err := base64.RawURLEncoding.DecodeString(key.PublicKey)
	if err != nil {
		return nil, err
	}
	parsed, err := x509.ParsePKIXPublicKey(der)
	if err != nil {
		return nil, err
	}
	switch public := parsed.(type) {
	case *ecdsa.PublicKey:
		if key.Algorithm == algorithmES256 && public.Curve == elliptic.P256() {
			return public, nil
		}
	case *rsa.PublicKey:
		if key.Algorithm == algorithmRS256 && public.N.BitLen() >= 2048 {
			return public, nil
		}
	}
	return nil, errors.New("this kind of passkey is not supported")
}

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
	if _, err := layout.lockWithRoom(); err != nil {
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
		// Read again: the lock may have changed while this waited.
		if lock, err = layout.lockWithRoom(); err != nil {
			return err
		}
		if slices.ContainsFunc(lock.Passkeys, func(known lockPasskey) bool { return known.ID == key.ID }) {
			return errors.New("this machine has that passkey already")
		}
		lock.Passkeys = append(lock.Passkeys, key)
		return writeJSONFile(layout.lock(), lock)
	}); err != nil {
		return err
	}
	fmt.Fprintf(out, "sam: done. An update of your tools from SAM now needs a passkey that this machine checks itself: %s\n", lock.names())
	fmt.Fprintf(out, "sam: if you lose it, run this here: sudo %s machine %s\n", layout.Binary(), unlockCommand)
	tellLock(ctx, layout, cp, system, out)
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
		tellLock(ctx, layout, newControlPlane(layout, id), system, out)
	}
	return nil
}

// tellLock only makes the page right at once. The service tells SAM as well, every few minutes.
func tellLock(ctx context.Context, layout Layout, cp *controlPlane, system string, out io.Writer) {
	path := "/api/machines/" + url.PathEscape(cp.id.NodeID) + "/lock"
	if err := cp.post(ctx, path, cp.id.MachineKey, map[string]any{"lock": layout.reportLock(system)}, nil); err != nil {
		fmt.Fprintln(out, "sam: SAM's page shows this in a few minutes.")
	}
}

// keepsLock refuses a version of this program that does not know the lock, and so would open it.
func (l Layout) keepsLock(ctx context.Context, next string) error {
	if !exists(l.lock()) {
		return nil
	}
	if version, err := output(ctx, next, "machine", lockCheckCommand); err != nil || version != lockVersion {
		return errors.New("it does not know the lock of this machine")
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
