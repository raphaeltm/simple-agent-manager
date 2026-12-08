package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/emersion/go-msgauth/dkim"
	"github.com/emersion/go-smtp"
)

const (
	testSecret  = "0123456789abcdef0123456789abcdef-test"
	testDomain  = "box.example"
	agentRcpt   = "agent+k3j2h7m9q2xw4n8p@agents.box.example"
	allowedFrom = "alice@sender.example"
)

// fakeDNS answers TXT lookups from a map; everything else is "not found".
type fakeDNS struct {
	txt map[string][]string
	// tempFail names that answer with a temporary DNS error.
	tempFail map[string]bool
	// fail names that answer with a DNS error that is neither temporary nor "not found".
	fail map[string]bool
}

func notFound(name string) error {
	return &net.DNSError{Err: "no such host", Name: name, IsNotFound: true}
}

func (f *fakeDNS) LookupTXT(_ context.Context, name string) ([]string, error) {
	name = strings.TrimSuffix(strings.ToLower(name), ".")
	if f.tempFail[name] {
		return nil, &net.DNSError{Err: "server misbehaving", Name: name, IsTemporary: true}
	}
	if f.fail[name] {
		return nil, &net.DNSError{Err: "query refused", Name: name}
	}
	if v, ok := f.txt[name]; ok {
		return v, nil
	}
	return nil, notFound(name)
}
func (f *fakeDNS) LookupMX(_ context.Context, name string) ([]*net.MX, error) {
	return nil, notFound(name)
}
func (f *fakeDNS) LookupIPAddr(_ context.Context, name string) ([]net.IPAddr, error) {
	return nil, notFound(name)
}
func (f *fakeDNS) LookupAddr(_ context.Context, addr string) ([]string, error) {
	return nil, notFound(addr)
}

// gatewayCall is what the fake Worker gateway received.
type gatewayCall struct {
	header http.Header
	host   string
	body   []byte
}

type fakeGateway struct {
	mu      sync.Mutex
	calls   []gatewayCall
	status  int
	verdict string
	// block, when set, runs before the answer (a slow Worker).
	block func(*http.Request)
}

func (g *fakeGateway) handler(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	g.mu.Lock()
	g.calls = append(g.calls, gatewayCall{header: r.Header.Clone(), host: r.Host, body: body})
	status, verdict, block := g.status, g.verdict, g.block
	g.mu.Unlock()
	if block != nil {
		block(r)
	}
	if r.Header.Get(headerGatewaySecret) != testSecret {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	if status != 0 {
		w.WriteHeader(status)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_, _ = io.WriteString(w, verdict)
}

func (g *fakeGateway) count() int {
	g.mu.Lock()
	defer g.mu.Unlock()
	return len(g.calls)
}

// Serve registers its listener before its first Accept. Waiting at that boundary
// keeps immediate test cleanup from shutting down a server that has not started.
type readyListener struct {
	net.Listener
	ready chan struct{}
	once  sync.Once
}

func (l *readyListener) Accept() (net.Conn, error) {
	l.once.Do(func() { close(l.ready) })
	return l.Listener.Accept()
}

type harness struct {
	t       *testing.T
	addr    string
	dns     *fakeDNS
	gateway *fakeGateway
	cfg     *Config
	key     ed25519.PrivateKey
	server  *smtp.Server
	// stop is the shutdown signal serveUntil waits on; served receives its result.
	stop     chan struct{}
	stopOnce sync.Once
	served   chan error
	done     chan struct{}
}

func (h *harness) shutdown() { h.stopOnce.Do(func() { close(h.stop) }) }

// newHarness runs the real receiver (config, listener limits, go-smtp server, session, gateway
// client) on a loopback port against a fake gateway HTTP server.
func newHarness(t *testing.T, mutate func(map[string]string)) *harness {
	t.Helper()
	gw := &fakeGateway{verdict: `{"outcome":"accepted"}`}
	srv := httptest.NewServer(http.HandlerFunc(gw.handler))
	t.Cleanup(srv.Close)

	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	dns := &fakeDNS{
		txt: map[string][]string{
			"sel._domainkey.sender.example": {"v=DKIM1; k=ed25519; p=" + base64.StdEncoding.EncodeToString(pub)},
			"sel._domainkey.evil.example":   {"v=DKIM1; k=ed25519; p=" + base64.StdEncoding.EncodeToString(pub)},
			// A sibling subdomain of the allowed sender's organizational domain (relaxed alignment).
			"sel._domainkey.tenant.sender.example": {"v=DKIM1; k=ed25519; p=" + base64.StdEncoding.EncodeToString(pub)},
			"_dmarc.sender.example":                {"v=DMARC1; p=reject"},
			// 127.0.0.1 is the test client; spf.example authorises it.
			"spf.example": {"v=spf1 ip4:127.0.0.1 -all"},
		},
		tempFail: map[string]bool{},
	}
	env := map[string]string{
		"SAM_DOMAIN":                    testDomain,
		"REVERSE_TUNNEL_GATEWAY_SECRET": testSecret,
		"SAM_MX_LISTEN":                 "127.0.0.1:0",
		"SAM_MX_GATEWAY_URL":            srv.URL + "/api/self-host/gateway/inbound-email",
		"SAM_MX_MAX_MESSAGE_BYTES":      "4096",
	}
	if mutate != nil {
		mutate(env)
	}
	cfg, err := LoadConfig(func(k string) string { return env[k] })
	if err != nil {
		t.Fatalf("config: %v", err)
	}
	server, err := newServer(cfg, NewBackend(cfg, dns, NewGateway(cfg)))
	if err != nil {
		t.Fatal(err)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	h := &harness{t: t, addr: ln.Addr().String(), dns: dns, gateway: gw, cfg: cfg, key: priv, server: server,
		stop: make(chan struct{}), served: make(chan error, 1), done: make(chan struct{})}
	ready := &readyListener{Listener: newLimitedListener(ln, cfg), ready: make(chan struct{})}
	go func() {
		defer close(h.done)
		h.served <- serveUntil(server, ready, h.stop, cfg.ShutdownGrace)
	}()
	<-ready.ready
	t.Cleanup(func() {
		// serveUntil owns server shutdown. Racing Close against its Shutdown can
		// double-close go-smtp's done channel. Join it before closing the gateway.
		h.shutdown()
		<-h.done
	})
	return h
}

func TestHarnessShutdownWithoutClients(t *testing.T) {
	h := newHarness(t, nil)
	// No SMTP handshake: cleanup must still join the server, and repeated
	// stop requests must leave shutdown under serveUntil's sole ownership.
	var stops sync.WaitGroup
	for range 2 {
		stops.Go(h.shutdown)
	}
	stops.Wait()
	<-h.done
	if err := <-h.served; err != nil {
		t.Fatalf("serveUntil: %v", err)
	}
}

func message(from, subject string) []byte {
	return []byte(strings.Join([]string{
		"From: Alice <" + from + ">",
		"To: " + agentRcpt,
		"Subject: " + subject,
		"Message-ID: <m-" + subject + "@sender.example>",
		"Date: " + time.Now().UTC().Format(time.RFC1123Z),
		"",
		"Please fix the login bug.",
		"",
	}, "\r\n"))
}

func (h *harness) sign(domain string, raw []byte) []byte {
	h.t.Helper()
	var out bytes.Buffer
	err := dkim.Sign(&out, bytes.NewReader(raw), &dkim.SignOptions{
		Domain: domain, Selector: "sel", Signer: h.key,
		HeaderKeys: []string{"From", "To", "Subject", "Message-ID", "Date"},
	})
	if err != nil {
		h.t.Fatal(err)
	}
	return out.Bytes()
}

// send runs one real SMTP transaction and returns the error from the step that failed.
func (h *harness) send(mailFrom string, rcpts []string, raw []byte) error {
	h.t.Helper()
	c, err := smtp.Dial(h.addr)
	if err != nil {
		return err
	}
	defer c.Close()
	if err := c.Hello("client.sender.example"); err != nil {
		return err
	}
	if err := c.Mail(mailFrom, nil); err != nil {
		return err
	}
	for _, r := range rcpts {
		if err := c.Rcpt(r, nil); err != nil {
			return err
		}
	}
	w, err := c.Data()
	if err != nil {
		return err
	}
	if _, err := w.Write(raw); err != nil {
		return err
	}
	if err := w.Close(); err != nil {
		return err
	}
	return c.Quit()
}

func smtpCode(t *testing.T, err error) int {
	t.Helper()
	var se *smtp.SMTPError
	if !errors.As(err, &se) {
		t.Fatalf("expected an SMTP error reply, got %v", err)
	}
	return se.Code
}

func TestAllowedSenderWithAlignedDKIMIsDeliveredToTheGateway(t *testing.T) {
	h := newHarness(t, nil)
	raw := h.sign("sender.example", message(allowedFrom, "dkim"))
	if err := h.send("bounce@other.example", []string{agentRcpt}, raw); err != nil {
		t.Fatalf("delivery failed: %v", err)
	}
	if h.gateway.count() != 1 {
		t.Fatalf("gateway calls = %d, want 1", h.gateway.count())
	}
	call := h.gateway.calls[0]
	for name, want := range map[string]string{
		headerGatewaySecret: testSecret,
		headerMailFrom:      "bounce@other.example",
		headerRcptTo:        agentRcpt,
		headerMailAuth:      "pass",
		headerMailAuthFrom:  allowedFrom,
		"X-Forwarded-Host":  "api." + testDomain,
		"Content-Type":      "message/rfc822",
	} {
		if got := call.header.Get(name); got != want {
			t.Errorf("%s = %q, want %q", name, got, want)
		}
	}
	if call.host != "api."+testDomain {
		t.Errorf("Host = %q", call.host)
	}
	if !bytes.Contains(call.body, []byte("Please fix the login bug.")) || !bytes.Contains(call.body, []byte("DKIM-Signature")) {
		t.Errorf("body was not the signed message: %q", call.body)
	}
}

func TestAlignedSPFPassIsEnough(t *testing.T) {
	h := newHarness(t, nil)
	// No DKIM; SPF for spf.example authorises 127.0.0.1 and From is the same domain.
	if err := h.send("bob@spf.example", []string{agentRcpt}, message("bob@spf.example", "spf")); err != nil {
		t.Fatalf("delivery failed: %v", err)
	}
	if got := h.gateway.calls[0].header.Get(headerMailAuthFrom); got != "bob@spf.example" {
		t.Fatalf("auth domain = %q", got)
	}
}

func TestSenderRefusedBySAMGets550DuringTheSession(t *testing.T) {
	h := newHarness(t, nil)
	h.gateway.verdict = `{"outcome":"rejected","reason":"Sender not allowed"}`
	raw := h.sign("sender.example", message("mallory@sender.example", "notallowed"))
	err := h.send("mallory@sender.example", []string{agentRcpt}, raw)
	if smtpCode(t, err) != 550 || !strings.Contains(err.Error(), "Sender not allowed") {
		t.Fatalf("want 550 Sender not allowed, got %v", err)
	}
	if h.gateway.count() != 1 {
		t.Fatalf("the gateway must decide; calls = %d", h.gateway.count())
	}
}

func TestForgedFromFailingDMARCIsRefusedWithoutCallingSAM(t *testing.T) {
	h := newHarness(t, nil)
	// Unsigned, and the envelope domain has no SPF: From sender.example is unauthenticated.
	err := h.send("x@nospf.example", []string{agentRcpt}, message(allowedFrom, "forged"))
	if smtpCode(t, err) != 550 || !strings.Contains(err.Error(), "authentication failed") {
		t.Fatalf("want 550 authentication failed, got %v", err)
	}
	if h.gateway.count() != 0 {
		t.Fatal("an unauthenticated message must not reach the Worker")
	}
}

func TestDKIMPassForAnotherDomainIsNotAligned(t *testing.T) {
	h := newHarness(t, nil)
	// Signed by evil.example (valid signature) but claiming From sender.example.
	raw := h.sign("evil.example", message(allowedFrom, "unaligned"))
	err := h.send("x@nospf.example", []string{agentRcpt}, raw)
	if smtpCode(t, err) != 550 {
		t.Fatalf("want 550, got %v", err)
	}
	// Control: SPF pass for a different domain is not aligned either.
	err = h.send("bob@spf.example", []string{agentRcpt}, message(allowedFrom, "spf-unaligned"))
	if smtpCode(t, err) != 550 {
		t.Fatalf("want 550 for unaligned SPF, got %v", err)
	}
	if h.gateway.count() != 0 {
		t.Fatal("unaligned mail must not reach the Worker")
	}
}

func TestOversizedMessageIsRefused(t *testing.T) {
	h := newHarness(t, nil)
	big := append(message(allowedFrom, "big"), bytes.Repeat([]byte(strings.Repeat("x", 78)+"\r\n"), 120)...)
	err := h.send(allowedFrom, []string{agentRcpt}, h.sign("sender.example", big))
	if smtpCode(t, err) != 552 {
		t.Fatalf("want 552, got %v", err)
	}
	if h.gateway.count() != 0 {
		t.Fatal("an oversized message must not reach the Worker")
	}
	// A single over-long line is refused permanently too, not deferred.
	long := append(message(allowedFrom, "long"), bytes.Repeat([]byte("y"), 3000)...)
	if code := smtpCode(t, h.send(allowedFrom, []string{agentRcpt}, long)); code != 552 {
		t.Fatalf("over-long line: want 552, got %d", code)
	}
}

func TestUnknownRecipientsAreRefusedAtRCPT(t *testing.T) {
	h := newHarness(t, nil)
	for _, rcpt := range []string{
		"agent+k3j2h7m9q2xw4n8p@other.example", // not this install: never a relay
		"postmaster@agents.box.example",
		"agent+short@agents.box.example",
		"agent+k3j2h7m9q2xw4n8i@agents.box.example", // 'i' is not in the key alphabet
	} {
		err := h.send(allowedFrom, []string{rcpt}, message(allowedFrom, "rcpt"))
		if smtpCode(t, err) != 550 {
			t.Errorf("%s: want 550, got %v", rcpt, err)
		}
	}
	if h.gateway.count() != 0 {
		t.Fatal("no message should reach the Worker")
	}
}

func TestOneRecipientPerTransaction(t *testing.T) {
	h := newHarness(t, nil)
	err := h.send(allowedFrom, []string{agentRcpt, "agent+loopback@agents.box.example"}, nil)
	if smtpCode(t, err) != 452 {
		t.Fatalf("want 452 for the second recipient, got %v", err)
	}
}

func TestGatewayFailureIsTemporary(t *testing.T) {
	for _, status := range []int{http.StatusInternalServerError, http.StatusNotFound} {
		h := newHarness(t, nil)
		h.gateway.status = status
		err := h.send(allowedFrom, []string{agentRcpt}, h.sign("sender.example", message(allowedFrom, "gw")))
		if smtpCode(t, err) != 451 {
			t.Fatalf("HTTP %d: want 451, got %v", status, err)
		}
	}
	// Wrong secret: the Worker answers 401 and the receiver defers rather than accepting.
	h := newHarness(t, func(env map[string]string) {
		env["REVERSE_TUNNEL_GATEWAY_SECRET"] = strings.Repeat("w", 40)
	})
	err := h.send(allowedFrom, []string{agentRcpt}, h.sign("sender.example", message(allowedFrom, "secret")))
	if smtpCode(t, err) != 451 {
		t.Fatalf("wrong secret: want 451, got %v", err)
	}
}

func TestDNSTempFailureIsTemporary(t *testing.T) {
	h := newHarness(t, nil)
	// The DKIM key cannot be read and SPF does not pass: retry later, never bounce.
	h.dns.tempFail["sel._domainkey.sender.example"] = true
	err := h.send("x@nospf.example", []string{agentRcpt}, h.sign("sender.example", message(allowedFrom, "temp")))
	if smtpCode(t, err) != 451 {
		t.Fatalf("want 451, got %v", err)
	}
}

func TestRelaxedModeDMARCTempFailureIsTemporary(t *testing.T) {
	h := newHarness(t, func(env map[string]string) { env["SAM_MX_RELAXED_ALIGNMENT"] = "true" })
	h.dns.tempFail["_dmarc.sender.example"] = true
	err := h.send(allowedFrom, []string{agentRcpt}, h.sign("sender.example", message(allowedFrom, "temp")))
	if smtpCode(t, err) != 451 {
		t.Fatalf("want 451, got %v", err)
	}
}

func TestRelaxedModeDMARCLookupFailureIsNotTreatedAsNoRecord(t *testing.T) {
	h := newHarness(t, func(env map[string]string) { env["SAM_MX_RELAXED_ALIGNMENT"] = "true" })
	// A DNS failure that is neither "not found" nor marked temporary (for example REFUSED) must
	// not read as "no record", which would apply relaxed alignment to a domain that asks for strict.
	h.dns.fail = map[string]bool{"_dmarc.sender.example": true}
	raw := h.sign("tenant.sender.example", message(allowedFrom, "refused-dns"))
	if smtpCode(t, h.send("x@nospf.example", []string{agentRcpt}, raw)) != 451 {
		t.Fatal("want 451 when the DMARC record cannot be read")
	}
}

func TestSiblingSubdomainIsNotAlignedByDefault(t *testing.T) {
	h := newHarness(t, nil)
	// Someone who controls tenant.sender.example signs mail From alice@sender.example.
	raw := h.sign("tenant.sender.example", message(allowedFrom, "sibling"))
	err := h.send("x@nospf.example", []string{agentRcpt}, raw)
	if smtpCode(t, err) != 550 {
		t.Fatalf("want 550 for a sibling-subdomain signature under strict alignment, got %v", err)
	}
	if h.gateway.count() != 0 {
		t.Fatal("unaligned mail must not reach the Worker")
	}
}

func TestRelaxedAlignmentIsAnOperatorChoice(t *testing.T) {
	h := newHarness(t, func(env map[string]string) { env["SAM_MX_RELAXED_ALIGNMENT"] = "true" })
	raw := h.sign("tenant.sender.example", message(allowedFrom, "relaxed"))
	if err := h.send("x@nospf.example", []string{agentRcpt}, raw); err != nil {
		t.Fatalf("relaxed alignment should accept the organizational domain: %v", err)
	}
	// ...unless the sender's DMARC record asks for strict DKIM alignment.
	h.dns.txt["_dmarc.sender.example"] = []string{"v=DMARC1; p=reject; adkim=s"}
	raw = h.sign("tenant.sender.example", message(allowedFrom, "relaxed-strict"))
	if smtpCode(t, h.send("x@nospf.example", []string{agentRcpt}, raw)) != 550 {
		t.Fatal("a DMARC adkim=s record must keep strict alignment in relaxed mode")
	}
}

func TestReplayedDKIMMessageForAnotherRecipientIsRefused(t *testing.T) {
	h := newHarness(t, nil)
	// Alice's genuine signed mail to Bob, re-sent to the agent address by someone else.
	raw := []byte(strings.Replace(string(message(allowedFrom, "replay")), "To: "+agentRcpt, "To: bob@elsewhere.example", 1))
	err := h.send("x@nospf.example", []string{agentRcpt}, h.sign("sender.example", raw))
	if smtpCode(t, err) != 550 || !strings.Contains(err.Error(), "signed To or Cc") {
		t.Fatalf("want 550 naming the signed To/Cc, got %v", err)
	}
	if h.gateway.count() != 0 {
		t.Fatal("a replayed message must not reach the Worker")
	}
}

func TestOldDKIMMessageIsRefused(t *testing.T) {
	h := newHarness(t, nil)
	raw := []byte(strings.Replace(string(message(allowedFrom, "old")),
		"Date: "+time.Now().UTC().Format(time.RFC1123Z),
		"Date: "+time.Now().Add(-8*24*time.Hour).UTC().Format(time.RFC1123Z), 1))
	err := h.send("x@nospf.example", []string{agentRcpt}, h.sign("sender.example", raw))
	if smtpCode(t, err) != 550 || !strings.Contains(err.Error(), "too old") {
		t.Fatalf("want 550 for a message older than SAM_MX_DKIM_MAX_AGE, got %v", err)
	}
}

func TestPrependedUnsignedToOrDateCannotRebindAReplay(t *testing.T) {
	h := newHarness(t, nil)
	signed := func(subject string) []byte {
		raw := []byte(strings.Replace(string(message(allowedFrom, subject)), "To: "+agentRcpt, "To: bob@elsewhere.example", 1))
		return h.sign("sender.example", raw)
	}
	// An unsigned To naming the agent address, prepended above the signed one.
	if smtpCode(t, h.send("x@nospf.example", []string{agentRcpt}, append([]byte("To: "+agentRcpt+"\r\n"), signed("dup-to")...))) != 550 {
		t.Fatal("want 550 for a prepended To")
	}
	old := []byte(strings.Replace(string(message(allowedFrom, "dup-date")),
		"Date: "+time.Now().UTC().Format(time.RFC1123Z),
		"Date: "+time.Now().Add(-30*24*time.Hour).UTC().Format(time.RFC1123Z), 1))
	fresh := "Date: " + time.Now().UTC().Format(time.RFC1123Z) + "\r\n"
	if smtpCode(t, h.send("x@nospf.example", []string{agentRcpt}, append([]byte(fresh), h.sign("sender.example", old)...))) != 550 {
		t.Fatal("want 550 for a prepended fresh Date")
	}
	if h.gateway.count() != 0 {
		t.Fatal("neither replay may reach the Worker")
	}
}

func TestFarFutureDKIMDateIsRefused(t *testing.T) {
	h := newHarness(t, nil)
	raw := []byte(strings.Replace(string(message(allowedFrom, "future")),
		"Date: "+time.Now().UTC().Format(time.RFC1123Z),
		"Date: "+time.Now().Add(2*time.Hour).UTC().Format(time.RFC1123Z), 1))
	if smtpCode(t, h.send("x@nospf.example", []string{agentRcpt}, h.sign("sender.example", raw))) != 550 {
		t.Fatal("want 550 for a Date two hours ahead")
	}
}

func TestAlignedSPFPassNeedsNoSignedRecipientOrDate(t *testing.T) {
	h := newHarness(t, nil)
	// An SPF pass is bound to the sending server, so the replay checks do not apply to it.
	raw := []byte(strings.Replace(string(message("bob@spf.example", "spf-bcc")), "To: "+agentRcpt, "To: team@spf.example", 1))
	if err := h.send("bob@spf.example", []string{agentRcpt}, raw); err != nil {
		t.Fatalf("aligned SPF pass refused: %v", err)
	}
}

func TestDKIMSignatureMustCoverToAndDate(t *testing.T) {
	h := newHarness(t, nil)
	for _, keys := range [][]string{
		{"From", "Subject", "Message-ID", "Date"},
		{"From", "To", "Subject", "Message-ID"},
	} {
		var out bytes.Buffer
		if err := dkim.Sign(&out, bytes.NewReader(message(allowedFrom, "partial-"+keys[1])), &dkim.SignOptions{
			Domain: "sender.example", Selector: "sel", Signer: h.key, HeaderKeys: keys,
		}); err != nil {
			t.Fatal(err)
		}
		if smtpCode(t, h.send("x@nospf.example", []string{agentRcpt}, out.Bytes())) != 550 {
			t.Fatalf("want 550 for a signature over %v", keys)
		}
	}
}

func TestShutdownWaitsForAnInFlightDelivery(t *testing.T) {
	h := newHarness(t, nil)
	release := make(chan struct{})
	var releaseOnce sync.Once
	releaseGateway := func() { releaseOnce.Do(func() { close(release) }) }
	t.Cleanup(releaseGateway) // a failing run must not leave the fake gateway blocked forever
	h.gateway.block = func(r *http.Request) {
		select {
		case <-release:
		case <-r.Context().Done():
		}
	}
	delivered := make(chan error, 1)
	go func() {
		delivered <- h.send("x@nospf.example", []string{agentRcpt}, h.sign("sender.example", message(allowedFrom, "drain")))
	}()
	deadline := time.Now().Add(3 * time.Second)
	for h.gateway.count() == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if h.gateway.count() != 1 {
		t.Fatal("the delivery never reached the gateway")
	}
	h.shutdown() // SIGTERM while the Worker is still answering
	select {
	case <-h.served:
		t.Fatal("serveUntil returned while a delivery was still in flight")
	case <-time.After(300 * time.Millisecond):
	}
	releaseGateway()
	if err := <-delivered; err != nil {
		t.Fatalf("the in-flight delivery was cut off: %v", err)
	}
	select {
	case err := <-h.served:
		if err != nil {
			t.Fatalf("serveUntil: %v", err)
		}
	case <-time.After(h.cfg.ShutdownGrace + 2*time.Second):
		t.Fatal("serveUntil did not return after the drain")
	}
}

func TestConfigRequiresSessionToOutlastADelivery(t *testing.T) {
	env := map[string]string{
		"SAM_DOMAIN":                    testDomain,
		"REVERSE_TUNNEL_GATEWAY_SECRET": testSecret,
		"SAM_MX_GATEWAY_URL":            "http://127.0.0.1:8080/api/self-host/gateway/inbound-email",
		"SAM_MX_MAX_SESSION":            "10m",
	}
	if _, err := LoadConfig(func(k string) string { return env[k] }); err == nil || !strings.Contains(err.Error(), "SAM_MX_MAX_SESSION") {
		t.Fatalf("want a refusal for a session shorter than read+DNS+gateway, got %v", err)
	}
	env["SAM_MX_MAX_SESSION"] = "11m"
	if _, err := LoadConfig(func(k string) string { return env[k] }); err != nil {
		t.Fatalf("control: 11m outlasts the defaults (10m20s): %v", err)
	}
}

// The gateway call follows the connection: when the session lifetime or a shutdown closes it, the
// call stops instead of running to its own timeout. (A client that hangs up mid-DATA is not
// noticed until then: go-smtp does not read the socket while Data runs.)
func TestGatewayCallStopsWhenTheConnectionCloses(t *testing.T) {
	h := newHarness(t, nil)
	cancelled := make(chan bool, 1)
	h.gateway.block = func(r *http.Request) {
		select {
		case <-r.Context().Done():
			cancelled <- true
		case <-time.After(5 * time.Second):
			cancelled <- false
		}
	}
	conn, err := net.Dial("tcp", h.addr)
	if err != nil {
		t.Fatal(err)
	}
	raw := h.sign("sender.example", message(allowedFrom, "hangup"))
	script := "EHLO client.sender.example\r\nMAIL FROM:<x@nospf.example>\r\nRCPT TO:<" + agentRcpt + ">\r\nDATA\r\n"
	if _, err := conn.Write([]byte(script)); err != nil {
		t.Fatal(err)
	}
	time.Sleep(100 * time.Millisecond) // let the 354 arrive before the message
	if _, err := conn.Write(append(raw, []byte("\r\n.\r\n")...)); err != nil {
		t.Fatal(err)
	}
	// Wait until the delivery is in the gateway, then close every connection (what the lifetime
	// timer and the shutdown grace do).
	deadline := time.Now().Add(3 * time.Second)
	for h.gateway.count() == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if h.gateway.count() != 1 {
		t.Fatal("the delivery never reached the gateway")
	}
	defer conn.Close()
	_ = h.server.Close()
	if !<-cancelled {
		t.Fatal("the gateway call kept running after its connection closed")
	}
}

func TestTrustedLoopbackSkipsAuthenticationAndSaysSo(t *testing.T) {
	h := newHarness(t, func(env map[string]string) { env["SAM_MX_TRUSTED_NETWORKS"] = "127.0.0.1/32" })
	if err := h.send(allowedFrom, []string{agentRcpt}, message(allowedFrom, "trusted")); err != nil {
		t.Fatalf("delivery failed: %v", err)
	}
	call := h.gateway.calls[0]
	if call.header.Get(headerMailAuth) != "trusted" || call.header.Get(headerMailAuthFrom) != allowedFrom {
		t.Fatalf("auth headers = %q/%q", call.header.Get(headerMailAuth), call.header.Get(headerMailAuthFrom))
	}
}

func TestTrustedNetworksMustBeLoopback(t *testing.T) {
	for _, bad := range []string{"0.0.0.0/0", "10.0.0.0/8", "127.0.0.0/4"} {
		if _, err := ParseTrustedNetworks(bad); err == nil {
			t.Errorf("%s accepted", bad)
		}
	}
}

func TestPerAddressConnectionRateLimit(t *testing.T) {
	h := newHarness(t, func(env map[string]string) { env["SAM_MX_CONNECTIONS_PER_IP_PER_MINUTE"] = "2" })
	for i := 0; i < 2; i++ {
		if err := h.send(allowedFrom, []string{agentRcpt}, h.sign("sender.example", message(allowedFrom, fmt.Sprint(i)))); err != nil {
			t.Fatalf("connection %d: %v", i, err)
		}
	}
	err := h.send(allowedFrom, []string{agentRcpt}, nil)
	if smtpCode(t, err) != 421 {
		t.Fatalf("want 421 on the third connection, got %v", err)
	}
}

func TestConfigRefusesUnsafeGateway(t *testing.T) {
	base := map[string]string{"SAM_DOMAIN": testDomain, "REVERSE_TUNNEL_GATEWAY_SECRET": testSecret}
	for name, mutate := range map[string]func(map[string]string){
		"short secret":   func(e map[string]string) { e["REVERSE_TUNNEL_GATEWAY_SECRET"] = "short" },
		"non-loopback":   func(e map[string]string) { e["SAM_MX_GATEWAY_URL"] = "http://10.0.0.5:8080/x" },
		"https off-box":  func(e map[string]string) { e["SAM_MX_GATEWAY_URL"] = "https://api.box.example/x" },
		"missing domain": func(e map[string]string) { delete(e, "SAM_DOMAIN") },
	} {
		env := map[string]string{}
		for k, v := range base {
			env[k] = v
		}
		mutate(env)
		if _, err := LoadConfig(func(k string) string { return env[k] }); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	cfg, err := LoadConfig(func(k string) string { return base[k] })
	if err != nil {
		t.Fatal(err)
	}
	want, _ := url.Parse("http://127.0.0.1:8080/api/self-host/gateway/inbound-email")
	if cfg.GatewayURL.String() != want.String() || cfg.Domain != "agents."+testDomain || cfg.ListenAddr != ":25" {
		t.Fatalf("defaults: %+v", cfg)
	}

}

func TestBareLineFeedsAreRefused(t *testing.T) {
	h := newHarness(t, func(env map[string]string) { env["SAM_MX_TRUSTED_NETWORKS"] = "127.0.0.1/32" })
	// A second From hidden behind a bare LF: two header parsers could disagree on it.
	raw := []byte("From: alice@sender.example\nFrom: mallory@evil.example\r\nTo: " + agentRcpt +
		"\r\nSubject: x\r\n\r\nbody\r\n")
	if code := smtpCode(t, h.send(allowedFrom, []string{agentRcpt}, raw)); code != 550 {
		t.Fatalf("want 550, got %d", code)
	}
	bareCR := []byte("From: alice@sender.example\r\nTo: " + agentRcpt + "\r\nSubject: x\rY\r\n\r\nbody\r\n")
	if code := smtpCode(t, h.send(allowedFrom, []string{agentRcpt}, bareCR)); code != 550 {
		t.Fatalf("bare CR: want 550, got %d", code)
	}
	if h.gateway.count() != 0 {
		t.Fatal("must not reach the Worker")
	}
}

func TestHeaderBlocksParsersCouldReadDifferentlyAreRefused(t *testing.T) {
	h := newHarness(t, func(env map[string]string) { env["SAM_MX_TRUSTED_NETWORKS"] = "127.0.0.1/32" })
	rest := "To: " + agentRcpt + "\r\nSubject: x\r\nMessage-ID: <h@sender.example>\r\n\r\nbody\r\n"
	for name, head := range map[string]string{
		// postal-mime reads "From :" as a From header; Go's net/mail does not.
		"space before colon": "From : victim@sender.example\r\nFrom: alice@sender.example\r\n",
		"tab before colon":   "From\t: victim@sender.example\r\nFrom: alice@sender.example\r\n",
		"duplicate subject":  "From: alice@sender.example\r\nSubject: injected\r\n",
		"duplicate sender":   "From: alice@sender.example\r\nSender: a@x.example\r\nSender: b@y.example\r\n",
		"leading fold":       " folded\r\nFrom: alice@sender.example\r\n",
		"two at signs":       "From: <a@b@sender.example>\r\n",
		"quoted local part":  "From: \"a b\"@sender.example\r\n",
		"domain literal":     "From: a@[127.0.0.1]\r\n",
	} {
		if code := smtpCode(t, h.send(allowedFrom, []string{agentRcpt}, []byte(head+rest))); code != 550 {
			t.Errorf("%s: want 550, got %d", name, code)
		}
	}
	if h.gateway.count() != 0 {
		t.Fatal("must not reach the Worker")
	}
	// Control: the same message with a clean header block is delivered.
	if err := h.send(allowedFrom, []string{agentRcpt}, []byte("From: alice@sender.example\r\n"+rest)); err != nil {
		t.Fatalf("control: %v", err)
	}
}

func TestDKIMSignatureMustCoverSubjectAndMessageID(t *testing.T) {
	h := newHarness(t, nil)
	var out bytes.Buffer
	raw := message(allowedFrom, "partial")
	if err := dkim.Sign(&out, bytes.NewReader(raw), &dkim.SignOptions{
		Domain: "sender.example", Selector: "sel", Signer: h.key,
		HeaderKeys: []string{"From", "To"},
	}); err != nil {
		t.Fatal(err)
	}
	err := h.send("x@nospf.example", []string{agentRcpt}, out.Bytes())
	if smtpCode(t, err) != 550 {
		t.Fatalf("want 550 for a signature leaving Subject/Message-ID unsigned, got %v", err)
	}
}

func TestEnvelopeSenderWithTwoAtSignsIsRefused(t *testing.T) {
	h := newHarness(t, nil)
	err := h.send("a@b@sender.example", []string{agentRcpt}, nil)
	if smtpCode(t, err) != 553 {
		t.Fatalf("want 553, got %v", err)
	}
}

func TestPerAddressConcurrencyCap(t *testing.T) {
	h := newHarness(t, func(env map[string]string) { env["SAM_MX_MAX_CONNECTIONS_PER_IP"] = "1" })
	first, err := smtp.Dial(h.addr)
	if err != nil {
		t.Fatal(err)
	}
	defer first.Close()
	if err := first.Hello("client.example"); err != nil {
		t.Fatal(err)
	}
	if code := smtpCode(t, h.send(allowedFrom, []string{agentRcpt}, nil)); code != 421 {
		t.Fatalf("want 421 for a second concurrent connection, got %d", code)
	}
}

func TestSessionLifetimeClosesIdleConnections(t *testing.T) {
	h := newHarness(t, func(env map[string]string) {
		env["SAM_MX_MAX_SESSION"] = "200ms"
		env["SAM_MX_READ_TIMEOUT"] = "50ms"
		env["SAM_MX_DNS_TIMEOUT"] = "50ms"
		env["SAM_MX_GATEWAY_TIMEOUT"] = "50ms"
	})
	c, err := smtp.Dial(h.addr)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	time.Sleep(400 * time.Millisecond)
	if err := c.Hello("client.example"); err == nil {
		t.Fatal("the connection outlived SAM_MX_MAX_SESSION")
	}
}

func TestClientKeyGroupsIPv6By64(t *testing.T) {
	a := clientKey(&net.TCPAddr{IP: net.ParseIP("2001:db8:1:2::1"), Port: 1})
	b := clientKey(&net.TCPAddr{IP: net.ParseIP("2001:db8:1:2:ffff::9"), Port: 2})
	c := clientKey(&net.TCPAddr{IP: net.ParseIP("2001:db8:1:3::1"), Port: 3})
	if a != b || a == c {
		t.Fatalf("keys: %s %s %s", a, b, c)
	}
}

func TestOverflowBucketInsteadOfLockout(t *testing.T) {
	cfg := &Config{MaxConnections: 100, MaxConnectionsPerIP: 10, ConnPerIPPerMin: 2, MaxTrackedIPs: 2}
	l := &limitedListener{cfg: cfg, now: time.Now, activeBy: map[string]int{}, perIP: map[string]int{}}
	for _, k := range []string{"a", "b"} {
		if _, refusal := l.admit(k); refusal != "" {
			t.Fatalf("%s refused", k)
		}
	}
	// New addresses past the table size share one bucket rather than being refused outright.
	if _, refusal := l.admit("c"); refusal != "" {
		t.Fatal("first overflow address refused")
	}
	if _, refusal := l.admit("d"); refusal != "" {
		t.Fatal("second overflow address refused")
	}
	if _, refusal := l.admit("e"); refusal == "" {
		t.Fatal("the shared overflow bucket is still rate-limited")
	}
}
