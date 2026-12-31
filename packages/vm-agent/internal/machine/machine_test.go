package machine

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha1"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"

	"github.com/workspace/vm-agent/internal/auth"
	"github.com/workspace/vm-agent/internal/samtools"
	"github.com/workspace/vm-agent/internal/sysinfo"
)

const testNodeToken = "the-real-node-token"

type seen struct{ method, path, auth, body string }

// fakeSAM is the control plane: it signs management tokens and records what machines send.
type fakeSAM struct {
	*httptest.Server
	key *rsa.PrivateKey
	mu  sync.Mutex
	got []seen
	// answers replaces the usual answer for some paths.
	answers map[string]any
	files   map[string]string
	status  map[string]int
	drops   string // the path whose calls lose their connection
	onCall  func(path string)
}

func (f *fakeSAM) setStatus(path string, status int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.status[path] = status
}

func newFakeSAM(t *testing.T) *fakeSAM {
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	f := &fakeSAM{key: key, status: map[string]int{}}
	f.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/.well-known/jwks.json" {
			e := big.NewInt(int64(key.E)).Bytes()
			reply(w, 200, map[string]any{"keys": []any{map[string]string{"kty": "RSA", "alg": "RS256", "use": "sig", "kid": "k",
				"n": base64.RawURLEncoding.EncodeToString(key.N.Bytes()), "e": base64.RawURLEncoding.EncodeToString(e)}}})
			return
		}
		body, _ := io.ReadAll(r.Body)
		f.mu.Lock()
		f.got = append(f.got, seen{r.Method, r.URL.Path, r.Header.Get("Authorization"), string(body)})
		status := f.status[r.URL.Path]
		f.mu.Unlock()
		if f.onCall != nil {
			f.onCall(r.URL.Path)
		}
		if f.drops == r.URL.Path {
			panic(http.ErrAbortHandler)
		}
		if status != 0 {
			reply(w, status, map[string]string{"error": "no"})
			return
		}
		if file, ok := f.files[r.URL.Path]; ok {
			_, _ = io.WriteString(w, file)
			return
		}
		if answer := f.answers[r.URL.Path]; answer != nil {
			reply(w, 200, answer)
			return
		}
		reply(w, 200, map[string]string{"answer": "from SAM"})
	}))
	t.Cleanup(f.Close)
	return f
}

func (f *fakeSAM) calls(path string) (out []seen) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, call := range f.got {
		if strings.HasPrefix(call.path, path) {
			out = append(out, call)
		}
	}
	return out
}

func (f *fakeSAM) management(t *testing.T, node, workspace, user string) string {
	claims := jwt.MapClaims{"iss": f.URL, "aud": "node-management", "sub": user, "node": node, "type": "node-management",
		"iat": time.Now().Unix(), "exp": time.Now().Add(time.Hour).Unix()}
	if workspace != "" {
		claims["workspace"] = workspace
	}
	token := jwt.NewWithClaims(jwt.SigningMethodRS256, claims)
	token.Header["kid"] = "k"
	signed, err := token.SignedString(f.key)
	if err != nil {
		t.Fatal(err)
	}
	return signed
}

// callback signs a workspace callback credential as SAM does (signCallbackToken in the API's jwt.ts):
// generation is its cgen, ttl its remaining lifetime.
func (f *fakeSAM) callback(t *testing.T, workspace, generation string, ttl time.Duration) string {
	t.Helper()
	claims := jwt.MapClaims{"iss": f.URL, "aud": "workspace-callback", "sub": workspace, "workspace": workspace,
		"type": "callback", "scope": "workspace", "iat": time.Now().Unix(), "exp": time.Now().Add(ttl).Unix()}
	if generation != "" {
		claims["cgen"] = generation
	}
	token := jwt.NewWithClaims(jwt.SigningMethodRS256, claims)
	token.Header["kid"] = "k"
	signed, err := token.SignedString(f.key)
	if err != nil {
		t.Fatal(err)
	}
	return signed
}

// stubLauncher stands in for a slot's agent process with a listener of its own.
type stubLauncher struct {
	mu      sync.Mutex
	servers map[string]*httptest.Server
	starts  int
	fail    error
	hang    bool  // Start waits until it is cancelled
	late    bool  // like hang, but the container appears after that
	unknown error // what Address answers when Docker itself is away
	// removeFails is how often Remove fails before it works.
	removeFails int
	// walkWaits are the workspaces whose removal waits for a walk shared by every slot.
	walkWaits map[string]bool
	// shields is what ShieldsSecret answers.
	shields bool
	// noAIRoute models a launcher whose machine service does not carry a chat's AI calls.
	noAIRoute bool
	hits      []seen
	uses      map[string][]usedPart
	hangs     string // the workspace that gives no answer when it is measured
	// namespaces is each running slot's network namespace identity; a start gives it a new one.
	// Listeners open on the test's own loopback (Path is empty).
	namespaces map[string]string
	// namespaceErr is what Namespace answers instead, and changeNamespace runs on its every call.
	namespaceErr    error
	changeNamespace func(id string)
	// refuses is a path the slot's agent answers 403; drops is one whose answer it never sends.
	refuses string
	drops   string
	// declines is a stop the slot's agent answers as it does a resume attempt that no longer owns the
	// chat: 200 with {"stopped":false}. Other stops answer with the chat's record.
	declines string
	// holds is a path whose answer waits until release is closed.
	holds   string
	release chan struct{}
	// guardErr is what GuardSamTools answers, and probes are the ports it was asked to check at.
	// guardTakes is how long each check takes; guardOverlap and guardCanceled record a check that ran
	// alongside another, or with an ended context.
	guardErr      error
	probes        []int
	guardTakes    time.Duration
	guarding      int
	guardOverlap  bool
	guardCanceled bool
	// holder is the user SamToolsPortHolder names (macLauncher), 0 for none found.
	holder int
	// beforeStart runs as Start begins, before anything of the slot runs.
	beforeStart func(id string)
}

func (l *stubLauncher) waitsOnWalk(workspaceID string, _ time.Time) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.walkWaits[workspaceID]
}

func (l *stubLauncher) Start(ctx context.Context, spec launchSpec) (string, error) {
	if l.beforeStart != nil {
		l.beforeStart(spec.WorkspaceID)
	}
	if l.hang || l.late {
		l.mu.Lock()
		l.starts++
		l.mu.Unlock()
		<-ctx.Done()
		if l.hang {
			return "", ctx.Err()
		}
		time.Sleep(200 * time.Millisecond)
	}
	if l.fail != nil {
		return "", l.fail
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if r.URL.Path != "/health" {
			l.mu.Lock()
			l.hits = append(l.hits, seen{r.Method, r.URL.Path, r.Header.Get("Authorization"), string(body)})
			l.mu.Unlock()
		}
		if l.refusesPath(r.URL.Path) {
			reply(w, http.StatusForbidden, map[string]string{"error": "no"})
			return
		}
		l.mu.Lock()
		drop := l.drops != "" && l.drops == r.URL.Path
		l.mu.Unlock()
		if drop {
			panic(http.ErrAbortHandler) // the connection closes with no answer
		}
		l.mu.Lock()
		declines := l.declines != "" && l.declines == r.URL.Path
		held := l.holds != "" && l.holds == r.URL.Path
		release := l.release
		l.mu.Unlock()
		if held {
			<-release
		}
		switch {
		case declines:
			reply(w, 200, map[string]bool{"stopped": false})
		case strings.HasSuffix(r.URL.Path, "/stop"):
			reply(w, 200, map[string]string{"workspaceId": spec.WorkspaceID, "status": "stopped"})
		default:
			reply(w, 200, map[string]string{"slot": spec.WorkspaceID})
		}
	}))
	l.mu.Lock()
	l.starts++
	l.servers[spec.WorkspaceID] = server
	if l.namespaces == nil {
		l.namespaces = map[string]string{}
	}
	ns := samtools.ContainerNamespace{ID: fmt.Sprintf("ns-%d", l.starts)}
	l.namespaces[spec.WorkspaceID] = ns.ID
	l.mu.Unlock()
	if spec.Network != nil {
		spec.Network(ns)
	}
	return server.Listener.Addr().String(), nil
}

func (l *stubLauncher) refusesPath(path string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.refuses != "" && l.refuses == path
}

func (l *stubLauncher) Namespace(_ context.Context, id string) (samtools.ContainerNamespace, error) {
	if l.changeNamespace != nil {
		l.changeNamespace(id)
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.namespaceErr != nil {
		return samtools.ContainerNamespace{}, l.namespaceErr
	}
	if l.servers[id] == nil {
		return samtools.ContainerNamespace{}, errNotRunning
	}
	return samtools.ContainerNamespace{ID: l.namespaces[id]}, nil
}

func (l *stubLauncher) Tools(context.Context) error        { return nil }
func (l *stubLauncher) Warm(context.Context, string) error { return nil }
func (l *stubLauncher) Prepare(_ context.Context, dir string) (place, error) {
	return place{Dir: dir, UserID: os.Getuid(), Ports: containerPorts}, os.MkdirAll(dir, 0o700)
}

func (l *stubLauncher) Dial(ctx context.Context, address string) (net.Conn, error) {
	return containerLauncher{}.Dial(ctx, address)
}

func (l *stubLauncher) Address(_ context.Context, id string) (string, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if server := l.servers[id]; server != nil && l.unknown == nil {
		return server.Listener.Addr().String(), nil
	}
	return "", l.unknown
}

func (l *stubLauncher) Remove(ctx context.Context, id string) error {
	l.mu.Lock()
	fails := l.removeFails > 0
	if fails {
		l.removeFails--
	}
	l.mu.Unlock()
	if fails {
		return errors.New("docker does not answer")
	}
	return l.Stop(ctx, id)
}

func (l *stubLauncher) Stop(_ context.Context, id string) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if server := l.servers[id]; server != nil {
		server.Close()
		delete(l.servers, id)
	}
	return nil
}

func (l *stubLauncher) Usage(ctx context.Context, id string) ([]usedPart, error) {
	if id == l.hangs {
		<-ctx.Done()
		return nil, ctx.Err()
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.servers[id] == nil {
		return nil, errNotRunning
	}
	return l.uses[id], l.unknown
}

func (l *stubLauncher) RemoveAll(context.Context) error { return nil }

func (l *stubLauncher) SamToolsPorts(string) ([]int, error) { return nil, nil }
func (l *stubLauncher) SamToolsProbes() []int               { return nil }

// SamToolsNeedsStandIn and CarriesAIRoute answer what the real slot container launcher answers, so
// the own Linux rig tests what an own Linux machine does: changing either answer there turns these
// tests red. A test can model a launcher without the route (noAIRoute).
func (l *stubLauncher) SamToolsNeedsStandIn() bool { return containerLauncher{}.SamToolsNeedsStandIn() }
func (l *stubLauncher) CarriesAIRoute() bool {
	return !l.noAIRoute && containerLauncher{}.CarriesAIRoute()
}

func (l *stubLauncher) GuardSamTools(ctx context.Context, probe int) error {
	l.mu.Lock()
	l.probes = append(l.probes, probe)
	l.guarding++
	l.guardOverlap = l.guardOverlap || l.guarding > 1
	takes := l.guardTakes
	l.mu.Unlock()
	time.Sleep(takes)
	l.mu.Lock()
	defer l.mu.Unlock()
	l.guarding--
	l.guardCanceled = l.guardCanceled || ctx.Err() != nil
	return l.guardErr
}
func (l *stubLauncher) ShieldsSecret() bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.shields
}

func (l *stubLauncher) started() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.starts
}

type rig struct {
	sam      *fakeSAM
	launcher *stubLauncher
	slots    *slotManager
	broker   http.Handler
	http     http.Handler
	layout   Layout
	id       *Identity
}

func newRig(t *testing.T, l launcher) *rig {
	layout := Layout{Root: t.TempDir()}
	if err := layout.create(); err != nil {
		t.Fatal(err)
	}
	return newRigAt(t, l, layout)
}

func newRigAt(t *testing.T, l launcher, layout Layout) *rig {
	sam := newFakeSAM(t)
	id := &Identity{NodeID: "NODE1", UserID: "user1", RuntimeIncarnationID: "inc1", CallbackToken: testNodeToken,
		MachineKey: "key", ControlPlaneURL: sam.URL}
	stub, _ := l.(*stubLauncher)
	if hidden, ok := l.(noWalk); ok {
		stub, _ = hidden.launcher.(*stubLauncher)
	}
	if stub != nil {
		stub.servers = map[string]*httptest.Server{}
	}
	cp := newControlPlane(layout, id)
	slots := newSlotManager(layout, cp, l)
	if stub != nil { // no test asks the machine it runs on
		slots.tools.host = (&fakeHost{}).tools()
	}
	close(slots.prepared)
	validator, err := auth.NewJWTValidator(sam.URL+"/.well-known/jwks.json", id.NodeID, sam.URL, "workspace-terminal")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(func() {
		cancel()
		// A start under way still writes the slot's record; the test's folder goes away next.
		eventually(t, "the last start ends", func() bool { return slots.startingCount() == 0 })
		for _, slot := range slots.list() {
			_ = l.Remove(context.Background(), slot.WorkspaceID)
		}
		slots.releaseAllSamToolsPorts()
	})
	return &rig{sam: sam, launcher: stub, slots: slots, layout: layout, id: id,
		broker: &broker{cp: cp, slots: slots, verify: verifyWorkspaceTokenWith(validator)},
		http:   (&server{id: id, cp: cp, slots: slots, jwt: validator, base: ctx}).routes()}
}

func call(h http.Handler, method, path, token string, header map[string]string, body any) *httptest.ResponseRecorder {
	raw, _ := json.Marshal(body)
	req := httptest.NewRequest(method, path, bytes.NewReader(raw))
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	for name, value := range header {
		req.Header.Set(name, value)
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	return w
}

func route(workspace string) map[string]string {
	return map[string]string{"X-SAM-Node-Id": "NODE1", "X-SAM-Workspace-Id": workspace}
}

func (r *rig) create(t *testing.T, workspace string) *httptest.ResponseRecorder {
	return call(r.http, "POST", "/workspaces", r.sam.management(t, "NODE1", workspace, "user1"), route(workspace),
		map[string]any{"workspaceId": workspace, "projectId": "proj-" + workspace, "callbackToken": "cb-" + workspace, "lightweight": false})
}

func eventually(t *testing.T, what string, ok func() bool) {
	t.Helper()
	within(t, 10*time.Second, what, ok)
}

func within(t *testing.T, limit time.Duration, what string, ok func() bool) {
	t.Helper()
	for end := time.Now().Add(limit); time.Now().Before(end); {
		if ok() {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("never happened: %s", what)
}

func deletion(workspace string) map[string]string {
	return map[string]string{"workspaceId": workspace, "nodeId": "NODE1", "nodeRuntimeIncarnationId": "inc1", "userId": "user1",
		"workspaceGeneration": "", "deletionMode": "explicit"}
}

func TestWorkspaceLifecycle(t *testing.T) {
	r := newRig(t, &stubLauncher{})
	if w := r.create(t, "WS1"); w.Code != http.StatusAccepted {
		t.Fatalf("create: %d %s", w.Code, w.Body)
	}
	eventually(t, "the create call reaches the slot's agent", func() bool {
		r.launcher.mu.Lock()
		defer r.launcher.mu.Unlock()
		return len(r.launcher.hits) == 1 && r.launcher.hits[0].path == "/workspaces" && strings.Contains(r.launcher.hits[0].body, "cb-WS1")
	})
	// SAM repeats the call when an answer is lost. It must not start a second agent.
	if w := r.create(t, "WS1"); w.Code != http.StatusAccepted || len(r.slots.list()) != 1 {
		t.Fatalf("repeated create: %d, %d slots", w.Code, len(r.slots.list()))
	}
	if w := call(r.http, "GET", "/workspaces/WS1/git/status", "", nil, nil); w.Code != 200 || !strings.Contains(w.Body.String(), "WS1") {
		t.Fatalf("proxy: %d %s", w.Code, w.Body)
	}
	for _, socket := range []string{"/agent/ws", "/boot-log/ws"} {
		if w := call(r.http, "GET", socket, "", route("WS1"), nil); w.Code != 200 || !strings.Contains(w.Body.String(), "WS1") {
			t.Fatalf("%s: %d %s", socket, w.Code, w.Body)
		}
		if w := call(r.http, "GET", socket, "", route("WS2"), nil); w.Code != http.StatusNotFound {
			t.Fatalf("%s for a workspace that is not here: %d", socket, w.Code)
		}
	}
	env, _ := os.ReadFile(r.layout.SlotEnv("WS1"))
	if len(env) == 0 || bytes.Contains(env, []byte(testNodeToken)) || bytes.Contains(env, []byte("MACHINE_KEY")) {
		t.Fatal("the node token must never reach a slot")
	}

	token := r.sam.management(t, "NODE1", "WS1", "user1")
	other := deletion("WS1")
	other["nodeRuntimeIncarnationId"] = "another"
	if w := call(r.http, "DELETE", "/workspaces/WS1", token, route("WS1"), other); w.Code != http.StatusConflict {
		t.Fatalf("deletion for another incarnation: %d", w.Code)
	}
	expired := deletion("WS1")
	expired["deletionMode"], expired["preservationExpiresAt"] = "automatic", time.Now().Add(-time.Minute).Format(time.RFC3339Nano)
	if w := call(r.http, "DELETE", "/workspaces/WS1", token, route("WS1"), expired); w.Code != http.StatusConflict {
		t.Fatalf("automatic deletion without a live snapshot: %d", w.Code)
	}
	if r.slots.get("WS1") == nil {
		t.Fatal("a refused deletion removed the workspace")
	}
	for range 2 { // the second call is SAM's retry
		w := call(r.http, "DELETE", "/workspaces/WS1", token, route("WS1"), deletion("WS1"))
		if w.Code != 200 || !strings.Contains(w.Body.String(), `"physicalDeleted":true`) || !strings.Contains(w.Body.String(), `"nodeRuntimeIncarnationId":"inc1"`) {
			t.Fatalf("delete: %d %s", w.Code, w.Body)
		}
	}
	if _, err := os.Stat(r.layout.SlotDir("WS1")); !os.IsNotExist(err) {
		t.Fatal("the workspace's files are still there")
	}
}

func TestManagementTokensAreBoundToNodeAndWorkspace(t *testing.T) {
	r := newRig(t, &stubLauncher{})
	body := map[string]string{"workspaceId": "WS1"}
	for name, token := range map[string]string{
		"none": "", "garbage": "x", "another node": r.sam.management(t, "NODE2", "WS1", "user1"),
		"another workspace": r.sam.management(t, "NODE1", "WS2", "user1"), "node-wide": r.sam.management(t, "NODE1", "", "user1"),
	} {
		if w := call(r.http, "POST", "/workspaces", token, route("WS1"), body); w.Code != http.StatusUnauthorized {
			t.Errorf("%s token: %d", name, w.Code)
		}
	}
	if len(r.slots.list()) != 0 {
		t.Fatal("a refused create made a slot")
	}
	if w := call(r.http, "GET", "/workspaces", r.sam.management(t, "NODE1", "WS1", "user1"), nil, nil); w.Code != http.StatusUnauthorized {
		t.Errorf("a workspace token listed the node: %d", w.Code)
	}
	if w := call(r.http, "GET", "/workspaces", r.sam.management(t, "NODE1", "", "user1"), nil, nil); w.Code != 200 {
		t.Errorf("node token: %d", w.Code)
	}
}

// The app's machine page formats these without checking, so a missing one breaks the whole page.
func TestMachinePageGetsEverySection(t *testing.T) {
	r := newRig(t, &stubLauncher{})
	w := call(r.http, "GET", "/system-info", r.sam.management(t, "NODE1", "", "user1"), map[string]string{"X-SAM-Node-Id": "NODE1"}, nil)
	var got map[string]map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &got); w.Code != 200 || err != nil {
		t.Fatalf("system info: %d %s", w.Code, w.Body)
	}
	for section, fields := range map[string][]string{
		"cpu": {"loadAvg1", "loadAvg5", "loadAvg15", "numCpu"}, "memory": {"totalBytes", "usedBytes", "usedPercent"},
		"disk": {"usedBytes", "usedPercent"}, "network": {"rxBytes"}, "uptime": {"seconds"},
		"docker": {"containerList"}, "software": {"nodeVersion"}, "agent": {"version"},
	} {
		for _, field := range fields {
			if got[section][field] == nil {
				t.Errorf("%s.%s is missing", section, field)
			}
		}
	}
}

func TestAWorkspaceThatCannotStartIsReportedAndRemoved(t *testing.T) {
	broken := newRig(t, &stubLauncher{fail: fmt.Errorf("no space left")})
	broken.create(t, "WS9")
	eventually(t, "the workspace that never started is gone", func() bool { return len(broken.slots.list()) == 0 })
	eventually(t, "the failure is reported to SAM", func() bool {
		calls := broken.sam.calls("/api/workspaces/WS9/provisioning-failed")
		return len(calls) == 1 && calls[0].auth == "Bearer cb-WS9" && strings.Contains(calls[0].body, "no space left")
	})
}

func TestBrokerGivesASlotOnlyItsOwnCalls(t *testing.T) {
	r := newRig(t, &stubLauncher{})
	one, _, _ := r.slots.allocate(createRequest{WorkspaceID: "WS1", ProjectID: "P1"})
	two, _, _ := r.slots.allocate(createRequest{WorkspaceID: "WS2", ProjectID: "P2"})
	do := func(path, token string, body any) int {
		return call(r.broker, "POST", path, token, nil, body).Code
	}
	for path, want := range map[string]int{
		"/slots/WS1/api/nodes/NODE1/ready":                          200,
		"/slots/WS1/api/nodes/NODE1/heartbeat":                      200,
		"/slots/WS1/api/projects/P1/node-acp-heartbeat":             200,
		"/slots/WS1/api/nodes/NODE1/errors":                         200,
		"/slots/WS1/api/projects/P2/node-acp-heartbeat":             403,
		"/slots/WS1/api/nodes/NODE2/errors":                         403,
		"/slots/WS1/api/nodes/NODE1/origin-ca-certificate":          403,
		"/slots/WS1/api/nodes/NODE1/token":                          403,
		"/slots/WS1/api/workspaces/WS2/callback-token/renew":        403,
		"/slots/WS2/api/projects/P2/node-acp-heartbeat":             401, // WS1's secret on WS2's path
		"/slots/NOPE/api/nodes/NODE1/heartbeat":                     404,
		"/api/nodes/NODE1/heartbeat":                                404,
		"/slots/WS1/api/nodes/NODE1/diagnostic-incidents/i1/upload": 200,
		// SAM's router would read these as another call, made with the machine's own token.
		"/slots/WS1/api/nodes/NODE1/diagnostic-incidents/../origin-ca-certificate":         403,
		"/slots/WS1/api/nodes/NODE1/diagnostic-incidents/%2e%2e/origin-ca-certificate":     403,
		"/slots/WS1/api/nodes/NODE1/diagnostic-incidents/%252e%252e/origin-ca-certificate": 403,
		"/slots/WS1/api/nodes/NODE1/diagnostic-incidents/..%2f..%2f..%2fworkspaces":        403,
		"/slots/WS1/api/nodes/NODE1/diagnostic-incidents/..%5corigin-ca-certificate":       403,
		"/slots/WS1/api/nodes/NODE1/errors%3Fx=/diagnostic-incidents/":                     403,
		"/slots/WS1/api/nodes/NODE1/diagnostic-incidents/x%23/artifacts":                   403,
		"/slots/WS1/api/nodes/NODE1/diagnostic-incidents//artifacts":                       403,
		"/slots/WS1/api/workspaces/WS1/../../nodes/NODE1/token":                            403,
	} {
		if got := do(path, one.Secret, map[string]string{}); got != want {
			t.Errorf("%s: got %d, want %d", path, got, want)
		}
	}
	if got := call(r.broker, "DELETE", "/slots/WS1/api/nodes/NODE1/diagnostic-incidents/i1", one.Secret, nil, nil).Code; got != 403 {
		t.Errorf("a workspace deleted an incident: %d", got)
	}
	for _, sent := range r.sam.calls("/") {
		if strings.Contains(sent.path, "..") || strings.Contains(sent.path, "origin-ca") {
			t.Errorf("SAM got %s", sent.path)
		}
	}
	if len(r.sam.calls("/api/nodes/NODE1/heartbeat")) != 0 {
		t.Error("a slot's heartbeat was passed on: it would report the node with one workspace")
	}
	if calls := r.sam.calls("/api/projects/P1/"); len(calls) != 1 || calls[0].auth != "Bearer "+testNodeToken {
		t.Errorf("project heartbeat forwarded as %+v", calls)
	}

	renew := "/slots/WS1/api/workspaces/WS1/callback-token/renew"
	if got := do(renew, "workspace-token", map[string]string{"nodeId": "NODE1", "nodeToken": two.Secret}); got != 401 {
		t.Errorf("renewal with another slot's secret: %d", got)
	}
	// A slot cannot pass the MCP renewal marker on to another call either.
	if got := call(r.broker, "POST", renew, "workspace-token", nil, map[string]any{"nodeId": "NODE1", "nodeToken": one.Secret, "slotSecretShielded": true}).Code; got != 200 {
		t.Errorf("renewal: %d", got)
	}
	calls := r.sam.calls("/api/workspaces/WS1/")
	if len(calls) != 1 || calls[0].auth != "Bearer workspace-token" || !strings.Contains(calls[0].body, testNodeToken) {
		t.Errorf("renewal forwarded as %+v", calls)
	}
	if strings.Contains(calls[0].body, "slotSecretShielded") {
		t.Errorf("the MCP renewal marker reached a callback token renewal: %s", calls[0].body)
	}
}

// The MCP token renewal carries the same two credentials plus the token it renews. The token must
// reach SAM unchanged, with the machine's node credential in place of the slot secret.
func TestBrokerPassesOnAnMcpTokenRenewalForItsOwnWorkspaceOnly(t *testing.T) {
	r := newRig(t, &stubLauncher{shields: true})
	one, _, _ := r.slots.allocate(createRequest{WorkspaceID: "WS1", ProjectID: "P1"})
	two, _, _ := r.slots.allocate(createRequest{WorkspaceID: "WS2", ProjectID: "P2"})
	if err := r.slots.start(context.Background(), one); err != nil {
		t.Fatal(err)
	}
	do := func(path, secret string) int {
		body := map[string]string{"nodeId": "NODE1", "nodeToken": secret, "mcpToken": "mcp-WS1"}
		return call(r.broker, "POST", path, "workspace-token", nil, body).Code
	}
	// Another workspace's path is not a renewal here: it needs the slot secret, then the allow-list.
	if got := do("/slots/WS1/api/workspaces/WS2/mcp-token/renew", one.Secret); got != 401 {
		t.Errorf("another workspace's renewal: %d", got)
	}
	if got := call(r.broker, "POST", "/slots/WS1/api/workspaces/WS2/mcp-token/renew", one.Secret, nil, map[string]string{}).Code; got != 403 {
		t.Errorf("another workspace's renewal with the slot secret: %d", got)
	}
	if got := do("/slots/WS1/api/workspaces/WS1/mcp-token/renew", two.Secret); got != 401 {
		t.Errorf("renewal with another slot's secret: %d", got)
	}
	if got := do("/slots/WS1/api/workspaces/WS1/mcp-token/renew", one.Secret); got != 200 {
		t.Errorf("renewal: %d", got)
	}
	calls := r.sam.calls("/api/workspaces/")
	if len(calls) != 1 || calls[0].path != "/api/workspaces/WS1/mcp-token/renew" || calls[0].auth != "Bearer workspace-token" {
		t.Fatalf("renewal forwarded as %+v", calls)
	}
	var sent map[string]any
	if err := json.Unmarshal([]byte(calls[0].body), &sent); err != nil {
		t.Fatal(err)
	}
	if sent["mcpToken"] != "mcp-WS1" || sent["nodeId"] != "NODE1" || sent["nodeToken"] != testNodeToken {
		t.Errorf("SAM got a body with nodeId %v, mcpToken kept %v, node token in place %v",
			sent["nodeId"], sent["mcpToken"] == "mcp-WS1", sent["nodeToken"] == testNodeToken)
	}
	// SAM renews an own machine's token only with this marker, which only this broker sets.
	if sent["slotSecretShielded"] != true {
		t.Errorf("SAM got no shielded marker: %v", sent["slotSecretShielded"])
	}
	// The fields are the ones SAM's own tests send (apps/api, mcp-token-renewal-real-sql.test.ts).
	raw, err := os.ReadFile(filepath.Join("testdata", "mcp-token-renewal-forwarded.json"))
	if err != nil {
		t.Fatal(err)
	}
	var contract map[string]any
	if err := json.Unmarshal(raw, &contract); err != nil {
		t.Fatal(err)
	}
	if got, want := slices.Sorted(maps.Keys(sent)), slices.Sorted(maps.Keys(contract)); !slices.Equal(got, want) {
		t.Errorf("forwarded fields %v, SAM expects %v", got, want)
	}
	if strings.Contains(calls[0].body, one.Secret) {
		t.Error("the slot secret reached SAM")
	}
}

// A slot without the shield record (an earlier agent's slot, or a Mac) gets no marker, whatever it
// sends itself: SAM then answers its designed "renewal unavailable" with the token's hard
// lifetime, which the agent records when the session outlives it.
func TestBrokerSendsNoShieldedMarkerForASlotWithoutTheRecord(t *testing.T) {
	r := newRig(t, &stubLauncher{})
	one, _, _ := r.slots.allocate(createRequest{WorkspaceID: "WS1", ProjectID: "P1"})
	if err := r.slots.start(context.Background(), one); err != nil {
		t.Fatal(err)
	}
	body := map[string]any{"nodeId": "NODE1", "nodeToken": one.Secret, "mcpToken": "mcp-WS1", "slotSecretShielded": true}
	if got := call(r.broker, "POST", "/slots/WS1/api/workspaces/WS1/mcp-token/renew", "workspace-token", nil, body).Code; got != 200 {
		t.Fatalf("renewal for an unshielded slot was not passed on: %d", got)
	}
	calls := r.sam.calls("/api/workspaces/WS1/mcp-token/renew")
	if len(calls) != 1 || strings.Contains(calls[0].body, "slotSecretShielded") || !strings.Contains(calls[0].body, "mcp-WS1") {
		t.Fatalf("SAM got %+v", calls)
	}
	// Without the slot secret it stays a credential error.
	body["nodeToken"] = "not-the-secret"
	if got := call(r.broker, "POST", "/slots/WS1/api/workspaces/WS1/mcp-token/renew", "workspace-token", nil, body).Code; got != 401 {
		t.Errorf("renewal without the slot secret: %d", got)
	}
}

// A slot counts as shielded only if its secret has been kept from the chat since the slot was
// created. A record from an earlier agent stays unshielded even
// when a shielding launcher starts it again: the secret is the same one.
func TestASlotIsShieldedOnlyIfEveryStartSinceItsCreationWas(t *testing.T) {
	stub := &stubLauncher{}
	r := newRig(t, stub)
	setShields := func(on bool) {
		stub.mu.Lock()
		stub.shields = on
		stub.mu.Unlock()
	}
	ctx := context.Background()

	// An earlier agent's record: created and started without the protection, then handed over.
	old, _, _ := r.slots.allocate(createRequest{WorkspaceID: "OLD1"})
	if err := r.slots.start(ctx, old); err != nil {
		t.Fatal(err)
	}
	if err := r.slots.change("OLD1", handedOver); err != nil {
		t.Fatal(err)
	}
	setShields(true)
	if err := r.slots.start(ctx, old); err != nil {
		t.Fatal(err)
	}
	if r.slots.get("OLD1").SecretShielded {
		t.Fatal("a shielded restart vouched for a secret the chat could already read")
	}
	body := map[string]string{"nodeId": "NODE1", "nodeToken": old.Secret, "mcpToken": "mcp-OLD1"}
	call(r.broker, "POST", "/slots/OLD1/api/workspaces/OLD1/mcp-token/renew", "workspace-token", nil, body)
	if calls := r.sam.calls("/api/workspaces/OLD1/mcp-token/renew"); len(calls) != 1 || strings.Contains(calls[0].body, "slotSecretShielded") {
		t.Errorf("SAM was told the restarted earlier slot is shielded: %+v", calls)
	}

	// Created by a shielding launcher: shielded before and after its start, and on disk.
	slot, _, _ := r.slots.allocate(createRequest{WorkspaceID: "WS1"})
	if !r.slots.get("WS1").SecretShielded {
		t.Fatal("a slot created by a shielding launcher is not shielded")
	}
	if err := r.slots.start(ctx, slot); err != nil {
		t.Fatal(err)
	}
	reloaded := newSlotManager(r.layout, r.slots.cp, r.launcher)
	if err := reloaded.adopt(); err != nil {
		t.Fatal(err)
	}
	if got := reloaded.get("WS1"); got == nil || !got.SecretShielded {
		t.Fatalf("the record on disk lost it: %+v", got)
	}
	if got := reloaded.get("OLD1"); got == nil || got.SecretShielded {
		t.Fatalf("the earlier record gained it on disk: %+v", got)
	}

	// One start without the protection ends it for good.
	setShields(false)
	if err := r.slots.start(ctx, slot); err != nil {
		t.Fatal(err)
	}
	if r.slots.get("WS1").SecretShielded {
		t.Fatal("an unshielded start kept the record")
	}
	setShields(true)
	if err := r.slots.start(ctx, slot); err != nil {
		t.Fatal(err)
	}
	if r.slots.get("WS1").SecretShielded {
		t.Fatal("a later shielded start restored it")
	}
}

func handedOver(s *Slot) { s.HandedOver = true }

// SAM's create call is gone with the old service, so such a workspace can never become ready.
func TestAnInterruptedStartIsReportedAfterARestart(t *testing.T) {
	r := newRig(t, &stubLauncher{})
	ctx := context.Background()
	const failed = "/api/workspaces/WS1/provisioning-failed"
	if _, _, err := r.slots.allocate(createRequest{WorkspaceID: "WS1", CallbackToken: "cb-WS1"}); err != nil {
		t.Fatal(err)
	}
	next := newSlotManager(r.layout, r.slots.cp, r.launcher)
	if err := next.adopt(); err != nil {
		t.Fatal(err)
	}
	r.sam.setStatus(failed, 503)
	next.settle(ctx)
	if next.get("WS1") == nil {
		t.Fatal("removed before SAM heard why")
	}
	r.sam.setStatus(failed, 0)
	next.settle(ctx)
	if calls := r.sam.calls(failed); len(calls) != 2 || calls[1].auth != "Bearer cb-WS1" || next.get("WS1") != nil || r.launcher.started() != 0 {
		t.Fatalf("%+v, still there: %v", calls, next.get("WS1") != nil)
	}

	// The service ended between SAM's answer and its own note of it: the workspace runs.
	if _, _, err := r.slots.allocate(createRequest{WorkspaceID: "WS2"}); err != nil {
		t.Fatal(err)
	}
	if err := next.adopt(); err != nil {
		t.Fatal(err)
	}
	r.sam.setStatus("/api/workspaces/WS2/provisioning-failed", 409)
	next.settle(ctx)
	next.settle(ctx)
	if slot := next.get("WS2"); slot == nil || !slot.HandedOver || !next.healthy(ctx, next.address("WS2")) {
		t.Fatalf("a workspace SAM uses was given up: %+v", slot)
	}
}

func TestDeletingAWorkspaceEndsItsStart(t *testing.T) {
	r := newRig(t, &stubLauncher{hang: true})
	r.create(t, "WS1")
	eventually(t, "the start is under way", func() bool { return r.launcher.started() == 1 })
	if n := r.slots.startingCount(); n != 1 {
		t.Fatalf("%d starting: an update would interrupt this one", n)
	}
	began := time.Now()
	w := call(r.http, "DELETE", "/workspaces/WS1", r.sam.management(t, "NODE1", "WS1", "user1"), route("WS1"), deletion("WS1"))
	if w.Code != 200 || time.Since(began) > 5*time.Second || r.slots.get("WS1") != nil {
		t.Fatalf("delete: %d after %s", w.Code, time.Since(began))
	}
	eventually(t, "nothing is starting", func() bool { return r.slots.startingCount() == 0 })
	if calls := r.sam.calls("/api/workspaces/WS1/provisioning-failed"); len(calls) != 0 {
		t.Errorf("a deleted workspace was reported as failed: %+v", calls)
	}
}

func TestDeletingAWorkspaceWithoutARecordStillRemovesIt(t *testing.T) {
	r := newRig(t, &stubLauncher{})
	slot, _, _ := r.slots.allocate(createRequest{WorkspaceID: "WS1"})
	if err := r.slots.start(context.Background(), slot); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(r.layout.SlotFile("WS1"), []byte("{half"), 0o600); err != nil {
		t.Fatal(err)
	}
	next := newSlotManager(r.layout, r.slots.cp, r.launcher)
	if err := errors.Join(next.adopt(), next.remove(context.Background(), "WS1")); err != nil {
		t.Fatal(err)
	}
	if address, _ := r.launcher.Address(context.Background(), "WS1"); address != "" {
		t.Error("it still runs")
	}
	for _, path := range []string{r.layout.SlotDir("WS1"), r.layout.SlotFile("WS1"), r.layout.SlotEnv("WS1")} {
		if _, err := os.Stat(path); !os.IsNotExist(err) {
			t.Errorf("%s is still there", path)
		}
	}
}

// A new version replaces the running one only when it is what SAM asked for and runs here.
func TestUpdateKeepsTheOldAgentUnlessTheNewOneRuns(t *testing.T) {
	r := newRig(t, &stubLauncher{})
	ctx := context.Background()
	if err := os.WriteFile(r.layout.Binary(), []byte("old"), 0o755); err != nil {
		t.Fatal(err)
	}
	agent := func() string { raw, _ := os.ReadFile(r.layout.Binary()); return string(raw) }
	serve := func(content string) { r.sam.files = map[string]string{"/api/agent/download": content} }
	for name, content := range map[string]string{
		"another version": "#!/bin/sh\necho other\n", "no program": "<html>", "one that crashes": "#!/bin/sh\nexit 1\n",
	} {
		serve(content)
		if updated, err := update(ctx, r.layout, r.slots.cp, wanted{AgentRelease: "new"}); updated || err == nil || agent() != "old" {
			t.Errorf("%s: updated=%v err=%v", name, updated, err)
		}
	}
	good := "#!/bin/sh\n[ \"$1 $2\" = \"machine version\" ] && echo new\n"
	serve(good)
	if updated, err := update(ctx, r.layout, r.slots.cp, wanted{AgentRelease: "new"}); !updated || err != nil || agent() != good {
		t.Errorf("updated=%v err=%v", updated, err)
	}
	if raw, _ := os.ReadFile(r.layout.previousBinary()); string(raw) != "old" {
		t.Errorf("the version to go back to is %q", raw)
	}
	if updated, err := update(ctx, r.layout, r.slots.cp, wanted{AgentRelease: sysinfo.Version}); updated || err != nil {
		t.Errorf("an update to the same version: updated=%v err=%v", updated, err)
	}

	r.sam.files["/cloudflared"] = "connector"
	sum := fmt.Sprintf("%x", sha256.Sum256([]byte("connector")))
	connector := Connector{Version: "2", URL: r.sam.URL + "/cloudflared", SHA256: strings.Repeat("0", 64)}
	if updated, err := update(ctx, r.layout, r.slots.cp, wanted{Cloudflared: connector}); updated || err == nil {
		t.Error("a tunnel connector with another checksum was accepted")
	}
	connector.SHA256 = sum
	for _, want := range []bool{true, false} { // the second time it is already there
		if updated, err := update(ctx, r.layout, r.slots.cp, wanted{Cloudflared: connector}); updated != want || err != nil {
			t.Errorf("connector: updated=%v err=%v, want %v", updated, err, want)
		}
	}
	if raw, _ := os.ReadFile(r.layout.Cloudflared()); string(raw) != "connector" {
		t.Errorf("connector is %q", raw)
	}
}

func TestSlotsSurviveARestartAndFinishDeleting(t *testing.T) {
	r := newRig(t, &stubLauncher{})
	ctx := context.Background()
	for _, id := range []string{"RUNS", "ENDED", "DELETING"} {
		slot, _, err := r.slots.allocate(createRequest{WorkspaceID: id})
		if err != nil || r.slots.start(ctx, slot) != nil || r.slots.change(id, handedOver) != nil {
			t.Fatal("could not start", id, err)
		}
	}
	before := r.slots.get("ENDED").Secret
	// The machine loses power while one is being deleted, and one container ends.
	gone := r.slots.get("DELETING")
	gone.Deleting = true
	_ = writeJSONFile(r.layout.SlotFile("DELETING"), gone)
	_ = r.launcher.Remove(ctx, "ENDED")

	next := newSlotManager(r.layout, r.slots.cp, r.launcher)
	if err := next.adopt(); err != nil {
		t.Fatal(err)
	}
	r.launcher.unknown = fmt.Errorf("docker does not answer")
	next.settle(ctx)
	if n := r.launcher.started(); n != 3 {
		t.Fatalf("slots were started without knowing whether they run: %d starts", n)
	}
	r.launcher.unknown = nil
	next.settle(ctx)
	if n := r.launcher.started(); n != 4 {
		t.Fatalf("%d starts: only the ended slot needs another", n)
	}
	for _, id := range []string{"RUNS", "ENDED"} {
		if !next.healthy(ctx, next.address(id)) {
			t.Errorf("%s does not answer after the restart", id)
		}
	}
	if next.get("ENDED").Secret != before {
		t.Error("a restarted slot lost its secret")
	}
	if _, err := os.Stat(r.layout.SlotDir("DELETING")); next.get("DELETING") != nil || !os.IsNotExist(err) {
		t.Error("an interrupted deletion was not finished")
	}
}

func TestASlotBeingCreatedIsLeftAlone(t *testing.T) {
	r := newRig(t, &stubLauncher{})
	if _, _, err := r.slots.allocate(createRequest{WorkspaceID: "WS1"}); err != nil {
		t.Fatal(err)
	}
	r.slots.settle(context.Background())
	unlock := r.slots.lock("WS1")
	r.slots.settle(context.Background())
	if n := r.launcher.started(); n != 0 {
		t.Fatal("a second start raced with the first")
	}
	unlock()
	if err := r.slots.change("WS1", handedOver); err != nil {
		t.Fatal(err)
	}
	r.slots.settle(context.Background())
	if n := r.launcher.started(); n != 1 {
		t.Fatalf("%d starts", n)
	}
}

func TestWorkspaceIDsCannotLeaveTheSlotsDirectory(t *testing.T) {
	for _, id := range []string{"", "..", "a/b", "a b", "a;b", strings.Repeat("a", 65)} {
		if validWorkspaceID(id) == nil {
			t.Errorf("%q accepted", id)
		}
	}
	if validWorkspaceID("01MAP0S95VBMGZXQAPS3SQD01J") != nil {
		t.Error("a real id was refused")
	}
}

// processLauncher runs the real agent as this user, without confinement.
type processLauncher struct {
	mu   sync.Mutex
	runs map[string]*exec.Cmd
}

func (l *processLauncher) Tools(context.Context) error        { return nil }
func (l *processLauncher) Warm(context.Context, string) error { return nil }
func (l *processLauncher) Prepare(_ context.Context, dir string) (place, error) {
	return place{Dir: dir, UserID: os.Getuid(), Ports: containerPorts}, os.MkdirAll(dir, 0o700)
}

func (l *processLauncher) Start(_ context.Context, spec launchSpec) (string, error) {
	cmd := exec.Command(spec.Binary)
	log, err := os.Create(filepath.Join(filepath.Dir(spec.Dir), "agent.log"))
	if err != nil {
		return "", err
	}
	env, err := os.ReadFile(spec.EnvFile)
	if err != nil {
		return "", err
	}
	cmd.Env, cmd.Dir, cmd.Stdout, cmd.Stderr = strings.Split(strings.TrimSpace(string(env)), "\n"), spec.Dir, log, log
	l.mu.Lock()
	defer l.mu.Unlock()
	l.runs[spec.WorkspaceID] = cmd
	return fmt.Sprintf("127.0.0.1:%d", containerPorts.Tunnel), cmd.Start()
}
func (l *processLauncher) Dial(ctx context.Context, address string) (net.Conn, error) {
	return containerLauncher{}.Dial(ctx, address)
}
func (l *processLauncher) Address(context.Context, string) (string, error) { return "", nil }
func (l *processLauncher) Usage(ctx context.Context, id string) ([]usedPart, error) {
	l.mu.Lock()
	cmd := l.runs[id]
	l.mu.Unlock()
	if cmd == nil {
		return nil, errNotRunning
	}
	out, err := output(ctx, "ps", "-p", strconv.Itoa(cmd.Process.Pid), "-o", "pid=,rss=,time=")
	if err != nil {
		return nil, err
	}
	return processUsage(out)
}
func (l *processLauncher) RemoveAll(context.Context) error { return nil }
func (l *processLauncher) ShieldsSecret() bool             { return false }

// Namespace: the test's own loopback; nothing here delivers SAM tools.
func (l *processLauncher) Namespace(context.Context, string) (samtools.ContainerNamespace, error) {
	return samtools.ContainerNamespace{ID: "process"}, nil
}
func (l *processLauncher) SamToolsPorts(string) ([]int, error)         { return nil, nil }
func (l *processLauncher) GuardSamTools(context.Context, int) error    { return nil }
func (l *processLauncher) SamToolsProbes() []int                       { return nil }
func (l *processLauncher) SamToolsNeedsStandIn() bool                  { return false }
func (l *processLauncher) CarriesAIRoute() bool                        { return false }
func (l *processLauncher) Remove(ctx context.Context, id string) error { return l.Stop(ctx, id) }
func (l *processLauncher) Stop(_ context.Context, id string) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if cmd := l.runs[id]; cmd != nil {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		delete(l.runs, id)
	}
	return nil
}

// The slot's side of the contract is the unmodified standalone agent, so run it.
func TestSlotRunsTheRealAgent(t *testing.T) {
	if testing.Short() {
		t.Skip("builds the agent")
	}
	r := newRig(t, &processLauncher{runs: map[string]*exec.Cmd{}})
	if out, err := exec.Command("go", "build", "-o", r.layout.Binary(), "../..").CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	listener, err := listenForSlotsWith(t.Context(), r.layout, net.Listen)
	if err != nil {
		t.Fatal(err)
	}
	brokerServer := &http.Server{Handler: r.broker}
	go func() { _ = brokerServer.Serve(listener) }()
	t.Cleanup(func() { _ = brokerServer.Close() })
	t.Cleanup(func() {
		if t.Failed() {
			log, _ := os.ReadFile(filepath.Join(r.layout.Slots(), "agent.log"))
			t.Logf("agent log:\n%s\nSAM saw: %+v", log, r.sam.calls("/"))
		}
	})
	if w := r.create(t, "WS1"); w.Code != http.StatusAccepted {
		t.Fatalf("create: %d %s", w.Code, w.Body)
	}
	eventually(t, "the agent reports the workspace ready", func() bool {
		return len(r.sam.calls("/api/workspaces/WS1/ready")) > 0
	})
	if calls := r.sam.calls("/api/nodes/NODE1/ready"); len(calls) != 0 {
		t.Errorf("the slot reported as the node: %+v", calls)
	}
	for _, sent := range r.sam.calls("/") {
		if slot := r.slots.get("WS1"); strings.Contains(sent.auth+sent.body, slot.Secret) {
			t.Errorf("a slot secret left the machine: %s %s", sent.method, sent.path)
		}
	}
	w := call(r.http, "GET", "/workspaces/WS1/agent-sessions", r.sam.management(t, "NODE1", "WS1", "user1"), route("WS1"), nil)
	if w.Code != 200 {
		t.Errorf("sessions through the machine: %d %s", w.Code, w.Body)
	}
	if w := call(r.http, "GET", "/workspaces/WS1/agent-sessions", "", route("WS1"), nil); w.Code != http.StatusUnauthorized {
		t.Errorf("sessions without a token: %d", w.Code)
	}
	// Its owner stops it, the machine reboots, and its owner starts it again.
	file := filepath.Join(r.layout.SlotDir("WS1"), "work", "unpushed.txt")
	if err := os.WriteFile(file, []byte("work"), 0o600); err != nil {
		t.Fatal(err)
	}
	control := func(action string, body any) *httptest.ResponseRecorder {
		return call(r.http, "POST", "/workspaces/WS1/"+action, r.sam.management(t, "NODE1", "WS1", "user1"), route("WS1"), body)
	}
	if w := control("stop", map[string]string{"expectedEvictionGeneration": ""}); w.Code != 200 {
		t.Fatalf("stop: %d %s", w.Code, w.Body)
	}
	// The agent hands in what it knows of the workspace's use when that stops. It learned it from the machine.
	history := r.sam.calls("/api/projects/proj-WS1/workspace-resource-history")
	if len(history) == 0 {
		t.Fatal("SAM has no history of what the workspace used")
	}
	var chunk struct {
		WorkspaceID  string
		SampleCount  int
		Summary      struct{ MemoryWorkingSetPeakBytes uint64 }
		Completeness map[string]any
	}
	if err := json.Unmarshal([]byte(history[0].body), &chunk); err != nil || chunk.WorkspaceID != "WS1" || chunk.SampleCount == 0 ||
		chunk.Summary.MemoryWorkingSetPeakBytes < 1<<20 || chunk.Completeness["status"] != "complete" || chunk.Completeness["source"] != "machine" {
		t.Errorf("history: %+v %v", chunk, err)
	}
	if err := r.slots.launcher.Stop(t.Context(), "WS1"); err != nil {
		t.Fatal(err)
	}
	r.slots.settle(t.Context())
	ready := len(r.sam.calls("/api/workspaces/WS1/ready"))
	eventually(t, "the restart is accepted", func() bool {
		return control("restart", map[string]string{"evictionGeneration": "01ARZ3NDEKTSV4RRFFQ69G5FAV", "expectedEvictionGeneration": ""}).Code == http.StatusAccepted
	})
	eventually(t, "the restarted workspace reports ready", func() bool {
		return len(r.sam.calls("/api/workspaces/WS1/ready")) > ready
	})
	if body, err := os.ReadFile(file); err != nil || string(body) != "work" {
		t.Errorf("unpushed work after a restart: %q %v", body, err)
	}
	last := deletion("WS1")
	last["workspaceGeneration"] = "01ARZ3NDEKTSV4RRFFQ69G5FAV"
	if w := call(r.http, "DELETE", "/workspaces/WS1", r.sam.management(t, "NODE1", "WS1", "user1"), route("WS1"), last); w.Code != 200 {
		t.Errorf("delete: %d %s", w.Code, w.Body)
	}
}

// npm itself is asked: it alone knows the name it sets an old version aside with.
func TestSharedAgentsInstallAfterNpmWasStoppedHalfway(t *testing.T) {
	if _, err := exec.LookPath("npm"); err != nil {
		t.Skip("npm is needed")
	}
	prefix, source := t.TempDir(), t.TempDir()
	modules := filepath.Join(prefix, "lib", "node_modules")
	install := func(version string) error {
		t.Helper()
		if err := os.WriteFile(filepath.Join(source, "package.json"), []byte(`{"name":"@sam-test/agent","version":"`+version+`"}`), 0o644); err != nil {
			t.Fatal(err)
		}
		pack := exec.Command("npm", "pack", "--silent")
		pack.Dir = source
		if out, err := pack.CombinedOutput(); err != nil {
			t.Fatalf("%v %s", err, out)
		}
		cmd := exec.Command("npm", "install", "-g", "--offline", "--no-audit", "--no-fund", filepath.Join(source, "sam-test-agent-"+version+".tgz"))
		cmd.Env = append(os.Environ(), "NPM_CONFIG_PREFIX="+prefix, "NPM_CONFIG_CACHE="+filepath.Join(source, "cache"))
		out, err := cmd.CombinedOutput()
		if err != nil {
			return fmt.Errorf("%w: %s", err, out)
		}
		return nil
	}
	if err := install("1.0.0"); err != nil {
		t.Fatal(err)
	}
	digest := sha1.Sum([]byte(filepath.Join(modules, "@sam-test", "agent")))
	name := regexp.MustCompile("[^a-zA-Z0-9]+").ReplaceAllString(base64.StdEncoding.EncodeToString(digest[:]), "")[:8]
	retired := filepath.Join(modules, "@sam-test", ".agent-"+name)
	leave := func() {
		t.Helper()
		if err := errors.Join(os.MkdirAll(retired, 0o755), os.WriteFile(filepath.Join(retired, "package.json"), nil, 0o644)); err != nil {
			t.Fatal(err)
		}
	}
	leave()
	// The npm that comes with nodeVersion fails here. Another npm on the test computer may cope.
	if err := install("2.0.0"); err == nil {
		t.Log("this npm copes with what it left behind")
	} else if !strings.Contains(err.Error(), "ENOTEMPTY") {
		t.Fatal(err)
	}
	leave()
	if err := deleteRetired(modules); err != nil || exists(retired) {
		t.Fatalf("what npm left behind is still there: %v", err)
	}
	if err := install("3.0.0"); err != nil {
		t.Error(err)
	}
	installed, err := os.ReadFile(filepath.Join(modules, "@sam-test", "agent", "package.json"))
	if err != nil || !strings.Contains(string(installed), "3.0.0") {
		t.Errorf("the new version is not there: %s %v", installed, err)
	}
}
