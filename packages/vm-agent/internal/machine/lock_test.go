package machine

import (
	"bytes"
	"context"
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// passkey stands in for a person's authenticator, with its private half.
type passkey struct {
	id     string
	signer crypto.Signer
}

func newPasskey(t *testing.T, id string) passkey {
	t.Helper()
	signer, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return passkey{id, signer}
}

func (p passkey) stored(t *testing.T) lockPasskey {
	t.Helper()
	der, err := x509.MarshalPKIXPublicKey(p.signer.Public())
	if err != nil {
		t.Fatal(err)
	}
	algorithm := algorithmES256
	if _, ok := p.signer.(*rsa.PrivateKey); ok {
		algorithm = algorithmRS256
	}
	return lockPasskey{ID: p.id, PublicKey: encoded(der), Algorithm: algorithm, Name: "Phone", AddedAt: time.Now().UTC()}
}

func encoded(raw []byte) string { return base64.RawURLEncoding.EncodeToString(raw) }

// assertion is what a browser fills in. A test changes one part of a good one.
type assertion struct {
	kind, origin, site, challenge string
	cross                         bool
	flags                         byte
}

func goodAssertion(challenge string) assertion {
	return assertion{kind: "webauthn.get", origin: "https://app.sam.test", site: "app.sam.test", challenge: challenge,
		flags: flagUserPresent | flagUserVerified}
}

func (p passkey) sign(t *testing.T, a assertion) *lockSignature {
	t.Helper()
	site := sha256.Sum256([]byte(a.site))
	authenticator := append(site[:], a.flags, 0, 0, 0, 0)
	client, _ := json.Marshal(map[string]any{"type": a.kind, "challenge": encoded([]byte(a.challenge)), "origin": a.origin, "crossOrigin": a.cross})
	hash := sha256.Sum256(client)
	digest := sha256.Sum256(append(append([]byte{}, authenticator...), hash[:]...))
	signature, err := p.signer.Sign(rand.Reader, digest[:], crypto.SHA256)
	if err != nil {
		t.Fatal(err)
	}
	return &lockSignature{PasskeyID: p.id, AuthenticatorData: encoded(authenticator), ClientData: encoded(client), Signature: encoded(signature)}
}

var lockedID = &Identity{NodeID: "NODE1", MachineKey: "key", ControlPlaneURL: "https://api.sam.test"}

func lockedLayout(t *testing.T, keys ...lockPasskey) Layout {
	t.Helper()
	layout := Layout{Root: t.TempDir()}
	if err := layout.create(); err != nil {
		t.Fatal(err)
	}
	if len(keys) > 0 {
		if err := writeJSONFile(layout.lock(), machineLock{keys}); err != nil {
			t.Fatal(err)
		}
	}
	return layout
}

func TestOnlyTheRightSignatureOpensTheLock(t *testing.T) {
	mine, other := newPasskey(t, "mine"), newPasskey(t, "mine") // the same id, another key
	windows, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	for name, test := range map[string]struct {
		by     passkey
		change func(*assertion)
		after  func(*lockSignature)
		refuse string
	}{
		"right":                    {by: mine},
		"right, with an RSA key":   {by: passkey{"windows", windows}},
		"another key":              {by: other, refuse: "signature is wrong"},
		"an unknown passkey":       {by: newPasskey(t, "unknown"), refuse: "does not know"},
		"for another tool":         {by: mine, change: func(a *assertion) { a.challenge = strings.Replace(a.challenge, "docker", "xcode", 1) }, refuse: "something else"},
		"for another machine":      {by: mine, change: func(a *assertion) { a.challenge = strings.Replace(a.challenge, "NODE1", "NODE2", 1) }, refuse: "something else"},
		"for another moment":       {by: mine, change: func(a *assertion) { a.challenge += "x" }, refuse: "something else"},
		"from another site":        {by: mine, change: func(a *assertion) { a.origin = "https://app.sam.test.evil.example" }, refuse: "another site"},
		"in a frame elsewhere":     {by: mine, change: func(a *assertion) { a.cross = true }, refuse: "another site"},
		"a passkey of another one": {by: mine, change: func(a *assertion) { a.site = "sam.test" }, refuse: "another site"},
		"a registration":           {by: mine, change: func(a *assertion) { a.kind = "webauthn.create" }, refuse: "no signature for an approval"},
		"nobody checked who it is": {by: mine, change: func(a *assertion) { a.flags = flagUserPresent }, refuse: "did not check who"},
		"changed afterwards":       {by: mine, after: func(s *lockSignature) { s.AuthenticatorData = s.AuthenticatorData[:len(s.AuthenticatorData)-3] + "BAA" }, refuse: "signature is wrong"},
		"too short":                {by: mine, after: func(s *lockSignature) { s.AuthenticatorData = "AAAA" }, refuse: "another site"},
		"no base64":                {by: mine, after: func(s *lockSignature) { s.Signature = "?" }, refuse: "illegal base64"},
	} {
		t.Run(name, func(t *testing.T) {
			layout := lockedLayout(t, mine.stored(t), passkey{"windows", windows}.stored(t))
			good := goodAssertion(lockChallenge("NODE1", "docker", layout.reportLock("linux").Nonce))
			if test.change != nil {
				test.change(&good)
			}
			signature := test.by.sign(t, good)
			if test.after != nil {
				test.after(signature)
			}
			err := layout.openLock(lockedID, "docker", signature)
			if test.refuse == "" {
				if err != nil {
					t.Fatal(err)
				}
				if err = layout.openLock(lockedID, "docker", signature); err == nil {
					t.Fatal("the same signature counted twice")
				}
				return
			}
			if err == nil || !strings.Contains(err.Error(), test.refuse) {
				t.Fatalf("got %v, want %q", err, test.refuse)
			}
		})
	}
}

func TestALockWithoutASignatureOrWithABrokenFileStaysShut(t *testing.T) {
	mine := newPasskey(t, "mine")
	if err := lockedLayout(t).openLock(lockedID, "docker", nil); err != nil {
		t.Errorf("a machine without a lock refuses: %v", err)
	}
	if err := lockedLayout(t, mine.stored(t)).openLock(lockedID, "docker", nil); err == nil {
		t.Error("opened without a signature")
	}
	for _, content := range []string{"", "{", "{}", `{"passkeys":[]}`} {
		layout := lockedLayout(t)
		if err := os.WriteFile(layout.lock(), []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := layout.openLock(lockedID, "docker", nil); !errors.Is(err, errLockBroken) {
			t.Errorf("%q: %v", content, err)
		}
		if report := layout.reportLock("linux"); report.State != "broken" {
			t.Errorf("%q is reported as %+v", content, report)
		}
	}
}

func TestANonceCountsForAWhile(t *testing.T) {
	mine := newPasskey(t, "mine")
	for name, test := range map[string]struct {
		age   time.Duration
		opens bool
	}{
		"new":                         {0, true},
		"the one before":              {lockNonceLife + time.Minute, true},
		"after a long time":           {2*lockNonceLife + time.Minute, false},
		"with a clock that went back": {-time.Hour, true},
	} {
		t.Run(name, func(t *testing.T) {
			layout := lockedLayout(t, mine.stored(t))
			nonce := layout.reportLock("linux").Nonce
			signature := mine.sign(t, goodAssertion(lockChallenge("NODE1", "docker", nonce)))
			if err := writeJSONFile(layout.lockNonces(), lockNonces{Current: nonce, ChangedAt: time.Now().Add(-test.age)}); err != nil {
				t.Fatal(err)
			}
			if again := layout.reportLock("linux").Nonce; (again == nonce) != (test.age == 0) {
				t.Errorf("nonce kept: %v", again == nonce)
			}
			if err := layout.openLock(lockedID, "docker", signature); (err == nil) != test.opens {
				t.Errorf("opens: %v", err)
			}
		})
	}
}

// throughSAM sends what goes to https://api.sam.test to the test's SAM.
func throughSAM(target string) http.RoundTripper {
	base, _ := url.Parse(target)
	return roundTrip(func(req *http.Request) (*http.Response, error) {
		req.URL.Scheme, req.URL.Host = base.Scheme, base.Host
		return http.DefaultTransport.RoundTrip(req)
	})
}

type roundTrip func(*http.Request) (*http.Response, error)

func (f roundTrip) RoundTrip(req *http.Request) (*http.Response, error) { return f(req) }

func TestALockedMachineUpdatesOnlyWithItsPasskey(t *testing.T) {
	mine := newPasskey(t, "mine")
	for name, signed := range map[string]bool{"signed": true, "SAM alone asks": false} {
		t.Run(name, func(t *testing.T) {
			r, u := newRig(t, &stubLauncher{}), &unit{}
			u.on(r.slots, ubuntuHost())
			r.id.ControlPlaneURL = "https://api.sam.test"
			r.slots.cp.http.Transport = throughSAM(r.sam.URL)
			if err := writeJSONFile(r.layout.lock(), machineLock{[]lockPasskey{mine.stored(t)}}); err != nil {
				t.Fatal(err)
			}
			r.renew(t)
			var said struct{ Lock lockReport }
			if err := json.Unmarshal([]byte(r.sam.calls(tokenPath)[0].body), &said); err != nil || said.Lock.State != "on" || said.Lock.Passkeys[0].Name != "Phone" {
				t.Fatalf("SAM does not hear of the lock: %+v %v", said, err)
			}
			offer := map[string]any{"id": "UPDATE1", "tool": "docker"}
			if signed {
				offer["signature"] = mine.sign(t, goodAssertion(lockChallenge("NODE1", "docker", said.Lock.Nonce)))
			}
			r.sam.answers = map[string]any{tokenPath: map[string]any{"callbackToken": "fresh", "toolUpdate": offer}}
			r.renew(t)
			if signed {
				eventually(t, "it starts", func() bool { return u.started() == 1 })
				if raw, _ := os.ReadFile(r.layout.updateRecord()); bytes.Contains(raw, []byte("signature")) {
					t.Error("the signature is kept")
				}
				u.end()
				r.told(t)
				return
			}
			if result := r.told(t); result.Status != toolFailed || result.Problem != problemLocked {
				t.Errorf("SAM was told %+v", result)
			}
			if u.started() != 0 || len(r.sam.calls(startPath)) != 0 {
				t.Error("it ran without the passkey")
			}
		})
	}
}

// page is SAM together with the browser of a person who types the code in.
type page struct {
	key    lockPasskey
	code   func(shown string) string // what the person, or somebody else, signs with
	change func(*lockAnswer)
	refuse string // what SAM says instead of starting
	out    *bytes.Buffer
	told   string
	asked  int
}

var shownCode = regexp.MustCompile(`code there: ([0-9A-Z-]{19})\n`)

func (p *page) RoundTrip(req *http.Request) (*http.Response, error) {
	w := httptest.NewRecorder()
	raw, _ := io.ReadAll(req.Body)
	switch {
	case req.URL.Host != "api.sam.test" || req.Header.Get("Authorization") != "Bearer key":
		w.WriteHeader(http.StatusUnauthorized)
	case req.URL.Path == "/api/machines/NODE1/lock":
		p.told = string(raw)
		_, _ = w.WriteString("{}")
	case req.URL.Path == "/api/machines/NODE1/lock-setup" && p.refuse != "":
		w.WriteHeader(http.StatusForbidden)
		_, _ = w.WriteString(p.refuse)
	case req.URL.Path == "/api/machines/NODE1/lock-setup":
		// By the clock of this machine it ran out long ago. SAM's counts.
		reply := map[string]any{"expiresAt": time.Now().Add(-time.Hour), "answer": nil}
		if p.asked++; p.asked > 2 {
			setup := lockSetup{p.code(strings.ReplaceAll(shownCode.FindStringSubmatch(p.out.String())[1], "-", ""))}
			answer := lockAnswer{PasskeyID: p.key.ID, PublicKey: p.key.PublicKey, Algorithm: p.key.Algorithm, Name: p.key.Name}
			answer.MAC = setup.mac("sam-machine-lock-passkey-v1", "NODE1", answer.PasskeyID, answer.PublicKey, fmt.Sprint(answer.Algorithm), answer.Name)
			if p.change != nil {
				p.change(&answer)
			}
			reply["answer"] = answer
		}
		_ = json.NewEncoder(w).Encode(reply)
	default:
		w.WriteHeader(http.StatusNotFound)
	}
	return w.Result(), nil
}

func runLock(t *testing.T, layout Layout, p *page) error {
	t.Helper()
	p.out = &bytes.Buffer{}
	before := http.DefaultTransport
	http.DefaultTransport, lockSetupInterval = p, time.Millisecond
	defer func() { http.DefaultTransport = before }()
	if err := writeJSONFile(layout.Identity(), lockedID); err != nil {
		t.Fatal(err)
	}
	return lockMachine(t.Context(), layout, "linux", p.out)
}

func same(shown string) string { return shown }

func TestAPersonLocksTheirMachineAndUnlocksIt(t *testing.T) {
	first, spare := newPasskey(t, "first"), newPasskey(t, "spare")
	layout := lockedLayout(t)
	for _, key := range []passkey{first, spare} {
		p := &page{key: key.stored(t), code: same}
		if err := runLock(t, layout, p); err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(p.told, `"state":"on"`) || !strings.Contains(p.out.String(), "https://app.sam.test/nodes/NODE1") {
			t.Errorf("SAM heard %s, the person read %s", p.told, p.out)
		}
		// SAM must not end a set-up that somebody started since.
		setup := lockSetup{strings.ReplaceAll(shownCode.FindStringSubmatch(p.out.String())[1], "-", "")}
		if !strings.Contains(p.told, `"setupId":"`+setup.id()+`"`) {
			t.Errorf("SAM does not know which set-up is over: %s", p.told)
		}
	}
	info, err := os.Stat(layout.lock())
	if err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("the lock's file: %v %v", info, err)
	}
	for _, key := range []passkey{first, spare} { // each opens it
		nonce := layout.reportLock("linux").Nonce
		if err := layout.openLock(lockedID, "docker", key.sign(t, goodAssertion(lockChallenge("NODE1", "docker", nonce)))); err != nil {
			t.Error(err)
		}
	}
	p := &page{}
	before := http.DefaultTransport
	http.DefaultTransport = p
	defer func() { http.DefaultTransport = before }()
	if err := unlockMachine(t.Context(), layout, "linux", io.Discard); err != nil {
		t.Fatal(err)
	}
	if lock, err := layout.readLock(); lock != nil || err != nil || exists(layout.lockNonces()) {
		t.Errorf("still there: %+v %v", lock, err)
	}
	// Without a set-up: this ends every one.
	if p.told != `{"lock":{"state":"off"}}` {
		t.Errorf("SAM heard %s", p.told)
	}
}

func TestALockRemovedMeanwhileStaysOff(t *testing.T) {
	first, spare := newPasskey(t, "first").stored(t), newPasskey(t, "spare").stored(t)
	layout := lockedLayout(t, first)
	p := &page{key: spare, code: same, change: func(*lockAnswer) {
		if err := os.Remove(layout.lock()); err != nil {
			t.Error(err)
		}
	}}
	if err := runLock(t, layout, p); err == nil || !strings.Contains(err.Error(), "was removed while this waited") {
		t.Errorf("got %v", err)
	}
	if exists(layout.lock()) || p.told != "" {
		t.Errorf("the lock is on again: %v, SAM heard %q", exists(layout.lock()), p.told)
	}
}

func TestNobodyElseCanAddAPasskey(t *testing.T) {
	theirs := newPasskey(t, "theirs")
	for name, p := range map[string]*page{
		"without the code":     {code: func(string) string { return "0000000000000000" }},
		"another key":          {code: same, change: func(a *lockAnswer) { a.PublicKey = newPasskey(t, "x").stored(t).PublicKey }},
		"another id":           {code: same, change: func(a *lockAnswer) { a.PasskeyID = "x" }},
		"another name":         {code: same, change: func(a *lockAnswer) { a.Name = "Your phone" }},
		"a kind not supported": {code: same},
	} {
		t.Run(name, func(t *testing.T) {
			p.key = theirs.stored(t)
			if name == "a kind not supported" {
				p.key.Algorithm = -8
			}
			layout := lockedLayout(t)
			if err := runLock(t, layout, p); err == nil || !strings.Contains(err.Error(), "Nothing was changed") {
				t.Errorf("got %v", err)
			}
			if exists(layout.lock()) {
				t.Error("the machine took it")
			}
		})
	}
}

func TestAMachineTakesNoPasskeyItCannotKeep(t *testing.T) {
	mine := newPasskey(t, "mine").stored(t)
	others := make([]lockPasskey, maxLockPasskeys)
	for i := range others {
		others[i] = newPasskey(t, fmt.Sprint("other", i)).stored(t)
	}
	for name, test := range map[string]struct {
		before []lockPasskey
		during []lockPasskey // what another run of the command leaves while this one waits
		broken bool
		says   string
		asks   bool
	}{
		"five are enough":           {before: others, says: "5 passkeys already"},
		"the fifth came meanwhile":  {before: others[:4], during: others, says: "5 passkeys already", asks: true},
		"one it has":                {before: []lockPasskey{mine}, says: "that passkey already", asks: true},
		"the same one meanwhile":    {during: []lockPasskey{mine}, says: "that passkey already", asks: true},
		"a lock that is unreadable": {broken: true, says: "machine unlock"},
	} {
		t.Run(name, func(t *testing.T) {
			layout := lockedLayout(t, test.before...)
			if test.broken {
				if err := os.WriteFile(layout.lock(), []byte("{"), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			p := &page{key: mine, code: same, change: func(*lockAnswer) {
				if test.during != nil {
					_ = writeJSONFile(layout.lock(), machineLock{test.during})
				}
			}}
			if err := runLock(t, layout, p); err == nil || !strings.Contains(err.Error(), test.says) {
				t.Errorf("got %v", err)
			}
			if (p.asked > 0) != test.asks || p.told != "" {
				t.Errorf("SAM was asked %d times and told %q", p.asked, p.told)
			}
		})
	}
}

func TestAPasskeyThatCameMeanwhileStays(t *testing.T) {
	mine, spare := newPasskey(t, "mine").stored(t), newPasskey(t, "spare").stored(t)
	layout := lockedLayout(t)
	p := &page{key: mine, code: same, change: func(*lockAnswer) { _ = writeJSONFile(layout.lock(), machineLock{[]lockPasskey{spare}}) }}
	if err := runLock(t, layout, p); err != nil {
		t.Fatal(err)
	}
	if lock, err := layout.readLock(); err != nil || len(lock.Passkeys) != 2 {
		t.Errorf("%+v %v", lock, err)
	}
}

func TestTheCommandSaysWhySAMStartsNothing(t *testing.T) {
	p := &page{refuse: `{"error":"FORBIDDEN","message":"An administrator turned this off"}`}
	if err := runLock(t, lockedLayout(t), p); err == nil || err.Error() != `SAM refused: "An administrator turned this off"` {
		t.Errorf("got %v", err)
	}
}

func TestOnlyRootMayChangeTheLock(t *testing.T) {
	ran := 0
	run := func() error { ran++; return nil }
	if err := asRoot(1000, run); err == nil || ran != 0 {
		t.Errorf("somebody else may: %v", err)
	}
	if err := asRoot(0, run); err != nil || ran != 1 {
		t.Errorf("root may not: %v", err)
	}
}

func TestALockThatCannotAskStaysOn(t *testing.T) {
	mine := newPasskey(t, "mine")
	layout := lockedLayout(t, mine.stored(t))
	if err := os.MkdirAll(filepath.Join(layout.lockNonces(), "in the way"), 0o700); err != nil {
		t.Fatal(err)
	}
	if report := layout.reportLock("linux"); report.State != "on" || report.Nonce != "" || len(report.Passkeys) != 1 {
		t.Errorf("reported as %+v", report)
	}
	if err := layout.openLock(lockedID, "docker", mine.sign(t, goodAssertion(lockChallenge("NODE1", "docker", "")))); err == nil {
		t.Error("opened without a nonce")
	}
}

func TestASignatureOpensTheLockOnceAlsoAtTheSameMoment(t *testing.T) {
	mine := newPasskey(t, "mine")
	layout := lockedLayout(t, mine.stored(t))
	signature := mine.sign(t, goodAssertion(lockChallenge("NODE1", "docker", layout.reportLock("linux").Nonce)))
	var opened atomic.Int32
	var all sync.WaitGroup
	for range 20 {
		all.Go(func() {
			if layout.openLock(lockedID, "docker", signature) == nil {
				opened.Add(1)
			}
		})
	}
	all.Wait()
	if opened.Load() != 1 {
		t.Errorf("opened %d times", opened.Load())
	}
}

// The signature is from Chrome, with the options that the page uses.
func TestABrowsersSignatureOpensTheLock(t *testing.T) {
	var made struct {
		Nonce     string
		Passkey   lockPasskey
		Signature lockSignature
	}
	if err := readJSON("testdata/lock-browser-signature.json", &made); err != nil {
		t.Fatal(err)
	}
	// What Chrome put in front: the site, a present and verified person, its second signature.
	site := sha256.Sum256([]byte("app.sam.test"))
	made.Signature.AuthenticatorData = encoded(append(site[:], flagUserPresent|flagUserVerified, 0, 0, 0, 2))
	for tool, opens := range map[string]bool{"podman": false, "docker": true} {
		layout := lockedLayout(t, made.Passkey)
		if err := writeJSONFile(layout.lockNonces(), lockNonces{Current: made.Nonce, ChangedAt: time.Now()}); err != nil {
			t.Fatal(err)
		}
		if err := layout.openLock(lockedID, tool, &made.Signature); (err == nil) != opens {
			t.Errorf("%s: %v", tool, err)
		}
	}
}

func TestAnAgentThatIgnoresTheLockIsNotInstalled(t *testing.T) {
	r := newRig(t, &stubLauncher{})
	if err := os.WriteFile(r.layout.Binary(), []byte("old"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := writeJSONFile(r.layout.lock(), machineLock{[]lockPasskey{newPasskey(t, "mine").stored(t)}}); err != nil {
		t.Fatal(err)
	}
	offer := func(version, content string) (bool, error) {
		r.sam.files = map[string]string{"/api/agent/download": content}
		return update(t.Context(), r.layout, r.slots.cp, wanted{AgentRelease: version})
	}
	if updated, err := offer("before", "#!/bin/sh\n[ $2 = version ] && echo before\n"); updated || err == nil {
		t.Errorf("updated=%v err=%v", updated, err)
	}
	if raw, _ := os.ReadFile(r.layout.Binary()); string(raw) != "old" || !r.layout.failedLately("before") {
		t.Errorf("the agent is %q now, tried again soon: %v", raw, !r.layout.failedLately("before"))
	}
	// This version of the lock, and a later one that still reads it.
	for version, content := range map[string]string{"next": knowsTheLock("next", 1), "later": knowsTheLock("later", 2)} {
		if updated, err := offer(version, content); !updated || err != nil {
			t.Errorf("%s: updated=%v err=%v", version, updated, err)
		}
	}
}

func knowsTheLock(version string, lock int) string {
	return fmt.Sprintf("#!/bin/sh\ncase $2 in version) echo %s;; lock-version) echo %d;; esac\n", version, lock)
}

// The agent is replaced while `machine lock` ends. One of the two has to come first.
func TestALockAddedDuringAnUpdateHolds(t *testing.T) {
	r := newRig(t, &stubLauncher{})
	if err := os.WriteFile(r.layout.Binary(), []byte("old"), 0o755); err != nil {
		t.Fatal(err)
	}
	r.sam.files = map[string]string{"/api/agent/download": "#!/bin/sh\n[ $2 = version ] && echo before\n"}
	done := make(chan error, 1)
	if err := r.layout.changeLock(func() error {
		go func() {
			_, err := update(t.Context(), r.layout, r.slots.cp, wanted{AgentRelease: "before"})
			done <- err
		}()
		eventually(t, "the download is here", func() bool { return exists(r.layout.Binary() + ".next") })
		time.Sleep(200 * time.Millisecond) // it would be in place by then
		return writeJSONFile(r.layout.lock(), machineLock{[]lockPasskey{newPasskey(t, "mine").stored(t)}})
	}); err != nil {
		t.Fatal(err)
	}
	if err := <-done; err == nil || !strings.Contains(err.Error(), "does not know the lock") {
		t.Errorf("got %v", err)
	}
	if raw, _ := os.ReadFile(r.layout.Binary()); string(raw) != "old" {
		t.Errorf("the agent is %q now", raw)
	}
}

// Right after an update the version before it can come back, and that one may not know the lock.
func TestNoNewLockWhileAnOlderAgentMayComeBack(t *testing.T) {
	older := "#!/bin/sh\necho before\n" // also without an error
	for name, at := range map[string]string{"from the start": "start", "while it waited": "wait", "it knows the lock": "never"} {
		t.Run(name, func(t *testing.T) {
			layout := lockedLayout(t)
			put := func(file, content string) {
				if err := os.WriteFile(file, []byte(content), 0o755); err != nil {
					t.Error(err)
				}
			}
			if err := os.MkdirAll(filepath.Dir(layout.Binary()), 0o755); err != nil {
				t.Fatal(err)
			}
			put(layout.Binary(), knowsTheLock("now", 1))
			put(layout.previousBinary(), knowsTheLock("before", 1))
			p := &page{key: newPasskey(t, "mine").stored(t), code: same}
			switch at {
			case "start":
				put(layout.previousBinary(), older)
			case "wait":
				p.change = func(*lockAnswer) { put(layout.previousBinary(), older) }
			}
			err := runLock(t, layout, p)
			if at == "never" {
				if err != nil || !exists(layout.lock()) {
					t.Errorf("not locked: %v", err)
				}
				return
			}
			if err == nil || !strings.Contains(err.Error(), "being updated") || exists(layout.lock()) {
				t.Errorf("got %v, locked: %v", err, exists(layout.lock()))
			}
			if at == "start" && p.asked != 0 {
				t.Error("it showed a code first")
			}
		})
	}
}

func TestTheLockNeedsSomethingToLock(t *testing.T) {
	if report := lockedLayout(t).reportLock("windows"); report != nil {
		t.Errorf("a system without updates offers a lock: %+v", report)
	}
	if err := lockMachine(context.Background(), lockedLayout(t), "windows", io.Discard); err == nil {
		t.Error("a system without updates can be locked")
	}
	if report := lockedLayout(t).reportLock("darwin"); report == nil || report.State != "off" {
		t.Errorf("a Mac, where SAM can switch Docker on, offers no lock: %+v", report)
	}
}

// The command that adds a machine looks for the lock there, and for an answer of at least 1. With
// another version, change it too: apps/api/src/services/machine-install-script.ts.
func TestLockAgreesWithTheInstallScript(t *testing.T) {
	if at := (Layout{DefaultRoot}).lock(); at != "/opt/sam/state/lock.json" || lockCheckCommand != "lock-version" || lockVersion != 1 {
		t.Errorf("the lock is at %s, %s answers %d", at, lockCheckCommand, lockVersion)
	}
}

// The page has the same values: apps/web/tests/unit/lib/machine-lock.test.ts.
func TestLockAgreesWithThePage(t *testing.T) {
	setup := lockSetup{"0123456789ABCDEF"}
	if setup.shown() != "0123-4567-89AB-CDEF" || setup.id() != "508bbd4e6a940d5febc048cc9c2301f82f593f46a7f038248f776285b6ba3924" {
		t.Errorf("shown %s, id %s", setup.shown(), setup.id())
	}
	_, err := setup.accept("NODE1", lockAnswer{PasskeyID: "key-1", PublicKey: "cHVibGlj", Algorithm: -7, Name: "My phone ☎",
		MAC: "419bdd41f71a7c0783e2ebc042f5edf3ee28205aea14c20d70b83bc7b6ffe677"})
	// The code is right. What it signed here is not a key.
	if err == nil || strings.Contains(err.Error(), "code") {
		t.Errorf("got %v", err)
	}
	challenge := base64.RawURLEncoding.EncodeToString([]byte(lockChallenge("NODE1", "docker", "nonce-1")))
	if challenge != "c2FtLW1hY2hpbmUtdXBkYXRlLXYxCk5PREUxCmRvY2tlcgpub25jZS0x" {
		t.Errorf("challenge %s", challenge)
	}
}
