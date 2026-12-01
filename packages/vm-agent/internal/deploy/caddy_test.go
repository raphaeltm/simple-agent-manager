package deploy

import (
	"context"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

type parsedCaddyRoute struct {
	Hostname string
	Upstream string
}

func parseGeneratedCaddyfile(input string) []parsedCaddyRoute {
	lines := strings.Split(input, "\n")
	routes := make([]parsedCaddyRoute, 0)
	for i := 0; i < len(lines); i++ {
		line := strings.TrimSpace(lines[i])
		if line == "" || strings.HasPrefix(line, "#") || !strings.HasSuffix(line, "{") {
			continue
		}
		hostname := strings.TrimSpace(strings.TrimSuffix(line, "{"))
		route := parsedCaddyRoute{Hostname: hostname}
		for i++; i < len(lines); i++ {
			inner := strings.TrimSpace(lines[i])
			if inner == "}" {
				break
			}
			if strings.HasPrefix(inner, "reverse_proxy ") {
				route.Upstream = strings.TrimSpace(strings.TrimPrefix(inner, "reverse_proxy "))
			}
		}
		routes = append(routes, route)
	}
	return routes
}

func TestGenerateCaddySnippet_RoundTripsMultiRouteConfig(t *testing.T) {
	routes := []RouteTarget{
		{Hostname: "r2-api-env123.apps.example.com", Service: "api", ContainerPort: 8080, HostPort: 35001},
		{Hostname: "r1-web-env123.apps.example.com", Service: "web", ContainerPort: 3000, HostPort: 35000},
	}

	caddyfile, err := GenerateCaddySnippet(routes, false)
	if err != nil {
		t.Fatalf("GenerateCaddySnippet: %v", err)
	}
	parsed := parseGeneratedCaddyfile(caddyfile)

	if len(parsed) != 2 {
		t.Fatalf("expected 2 parsed routes, got %d: %#v\n%s", len(parsed), parsed, caddyfile)
	}
	if parsed[0].Hostname != "r1-web-env123.apps.example.com" {
		t.Fatalf("routes should be sorted by hostname, got first host %q", parsed[0].Hostname)
	}
	if parsed[0].Upstream != "127.0.0.1:35000" {
		t.Fatalf("unexpected first upstream %q", parsed[0].Upstream)
	}
	if parsed[1].Hostname != "r2-api-env123.apps.example.com" {
		t.Fatalf("unexpected second host %q", parsed[1].Hostname)
	}
	if parsed[1].Upstream != "127.0.0.1:35001" {
		t.Fatalf("unexpected second upstream %q", parsed[1].Upstream)
	}

	roundTrip := make([]RouteTarget, 0, len(parsed))
	for _, route := range parsed {
		_, portText, ok := strings.Cut(route.Upstream, ":")
		if !ok {
			t.Fatalf("upstream missing port: %q", route.Upstream)
		}
		port, err := strconv.Atoi(portText)
		if err != nil {
			t.Fatalf("parse upstream port: %v", err)
		}
		roundTrip = append(roundTrip, RouteTarget{Hostname: route.Hostname, HostPort: port})
	}

	if len(roundTrip) != len(routes) {
		t.Fatalf("roundtrip route count mismatch")
	}
}

func TestGenerateCaddySnippet_EmitsCustomDomainSiteBlock(t *testing.T) {
	caddyfile, err := GenerateCaddySnippet([]RouteTarget{
		{Hostname: "app.customer.example.com", Service: "web", ContainerPort: 3000, HostPort: 35000},
	}, false)
	if err != nil {
		t.Fatalf("GenerateCaddySnippet: %v", err)
	}

	parsed := parseGeneratedCaddyfile(caddyfile)
	if len(parsed) != 1 {
		t.Fatalf("expected 1 parsed route, got %d: %#v\n%s", len(parsed), parsed, caddyfile)
	}
	if parsed[0].Hostname != "app.customer.example.com" {
		t.Fatalf("unexpected custom hostname %q", parsed[0].Hostname)
	}
	if parsed[0].Upstream != "127.0.0.1:35000" {
		t.Fatalf("custom hostname should reuse parent route hostPort, got upstream %q", parsed[0].Upstream)
	}
}

func TestGenerateRootCaddyfile_EmitsGlobalOptionsForACME(t *testing.T) {
	withOpts := GenerateRootCaddyfile(CaddyfileOptions{
		ACMEEmail: "ops@example.com",
		ACMECA:    "https://acme-staging-v02.api.letsencrypt.org/directory",
	})
	if !strings.Contains(withOpts, "\temail ops@example.com\n") {
		t.Fatalf("expected email directive in global block, got:\n%s", withOpts)
	}
	if !strings.Contains(withOpts, "\tacme_ca https://acme-staging-v02.api.letsencrypt.org/directory\n") {
		t.Fatalf("expected acme_ca directive in global block, got:\n%s", withOpts)
	}
	if optsIdx, importIdx := strings.Index(withOpts, "email ops@example.com"), strings.Index(withOpts, "import sites/*"); optsIdx == -1 || importIdx == -1 || optsIdx > importIdx {
		t.Fatalf("global options block must precede sites import, got:\n%s", withOpts)
	}

	// No options -> no global block (Caddy defaults apply, no leading "{").
	noOpts := GenerateRootCaddyfile(CaddyfileOptions{})
	body := strings.TrimPrefix(noOpts, "# Managed by SAM deployment agent.\n")
	if strings.HasPrefix(strings.TrimSpace(body), "{") {
		t.Fatalf("expected no global options block when ACME options are empty, got:\n%s", noOpts)
	}
}

func TestReloadCaddy_AtomicallyWritesActiveConfigAndInvokesReload(t *testing.T) {
	dir := t.TempDir()
	disk, err := NewDiskState(filepath.Join(dir, "state"))
	if err != nil {
		t.Fatalf("NewDiskState: %v", err)
	}
	state := &ReleaseState{Seq: 1, EnvironmentID: "env", NodeID: "node", Status: StatusApplying}
	caddyfile, err := GenerateCaddySnippet([]RouteTarget{{Hostname: "app.apps.example.com", ContainerPort: 3000, HostPort: 35000}}, false)
	if err != nil {
		t.Fatalf("GenerateCaddySnippet: %v", err)
	}
	if err := disk.WriteRelease(state, "compose", caddyfile); err != nil {
		t.Fatalf("WriteRelease: %v", err)
	}

	reloadLog := filepath.Join(dir, "reload.log")
	reloadScript := filepath.Join(dir, "reload.sh")
	if err := os.WriteFile(reloadScript, []byte("#!/bin/sh\necho reloaded > \"$1\"\n"), 0755); err != nil {
		t.Fatalf("write reload script: %v", err)
	}
	engine := NewEngine(disk, nil, EngineConfig{
		EnvironmentID:  "env",
		CaddyfilePath:  filepath.Join(dir, "active", "Caddyfile"),
		CaddyReloadCmd: reloadScript + " " + reloadLog,
	})
	if err := engine.reloadCaddy(t.Context(), disk.CaddyfilePath(1)); err != nil {
		t.Fatalf("reloadCaddy: %v", err)
	}

	active, err := os.ReadFile(engine.cfg.CaddyfilePath)
	if err != nil {
		t.Fatalf("read active Caddyfile: %v", err)
	}
	if !strings.Contains(string(active), "import sites/*") {
		t.Fatalf("active Caddyfile missing sites import: %q", string(active))
	}
	snippet, err := os.ReadFile(filepath.Join(filepath.Dir(engine.cfg.CaddyfilePath), "sites", "env.caddy"))
	if err != nil {
		t.Fatalf("read active Caddy snippet: %v", err)
	}
	if string(snippet) != caddyfile {
		t.Fatalf("active Caddy snippet mismatch: %q", string(snippet))
	}
	logBytes, err := os.ReadFile(reloadLog)
	if err != nil {
		t.Fatalf("reload command did not run: %v", err)
	}
	if strings.TrimSpace(string(logBytes)) != "reloaded" {
		t.Fatalf("unexpected reload log %q", string(logBytes))
	}
}

func TestReloadCaddy_ReturnsReloadFailure(t *testing.T) {
	dir := t.TempDir()
	disk, err := NewDiskState(filepath.Join(dir, "state"))
	if err != nil {
		t.Fatalf("NewDiskState: %v", err)
	}
	state := &ReleaseState{Seq: 1, EnvironmentID: "env", NodeID: "node", Status: StatusApplying}
	if err := disk.WriteRelease(state, "compose", "app.apps.example.com {\n\treverse_proxy 127.0.0.1:35000\n}\n"); err != nil {
		t.Fatalf("WriteRelease: %v", err)
	}

	engine := NewEngine(disk, nil, EngineConfig{
		CaddyfilePath:  filepath.Join(dir, "active", "Caddyfile"),
		CaddyReloadCmd: "false",
	})

	err = engine.reloadCaddy(t.Context(), disk.CaddyfilePath(1))
	if err == nil {
		t.Fatal("expected reload failure")
	}
	if !strings.Contains(err.Error(), "false") {
		t.Fatalf("expected command in error, got %v", err)
	}
}

func TestReloadCaddy_RestartsCaddyWhenAdminEndpointIsUnavailable(t *testing.T) {
	dir := t.TempDir()
	disk, err := NewDiskState(filepath.Join(dir, "state"))
	if err != nil {
		t.Fatalf("NewDiskState: %v", err)
	}
	state := &ReleaseState{Seq: 1, EnvironmentID: "env", NodeID: "node", Status: StatusApplying}
	caddyfile := "app.apps.example.com {\n\treverse_proxy 127.0.0.1:35000\n}\n"
	if err := disk.WriteRelease(state, "compose", caddyfile); err != nil {
		t.Fatalf("WriteRelease: %v", err)
	}

	reloadScript := filepath.Join(dir, "reload.sh")
	if err := os.WriteFile(reloadScript, []byte(`#!/bin/sh
echo 'Error: sending configuration to instance: performing request: Post "http://localhost:2019/load": dial tcp [::1]:2019: connect: connection refused' >&2
exit 1
`), 0755); err != nil {
		t.Fatalf("write reload script: %v", err)
	}
	restartLog := filepath.Join(dir, "restart.log")
	restartScript := filepath.Join(dir, "restart.sh")
	if err := os.WriteFile(restartScript, []byte("#!/bin/sh\necho restarted > \"$1\"\n"), 0755); err != nil {
		t.Fatalf("write restart script: %v", err)
	}

	engine := NewEngine(disk, nil, EngineConfig{
		EnvironmentID:   "env",
		CaddyfilePath:   filepath.Join(dir, "active", "Caddyfile"),
		CaddyReloadCmd:  reloadScript,
		CaddyRestartCmd: restartScript + " " + restartLog,
	})
	if err := engine.reloadCaddy(t.Context(), disk.CaddyfilePath(1)); err != nil {
		t.Fatalf("reloadCaddy: %v", err)
	}

	active, err := os.ReadFile(engine.cfg.CaddyfilePath)
	if err != nil {
		t.Fatalf("read active Caddyfile: %v", err)
	}
	if !strings.Contains(string(active), "import sites/*") {
		t.Fatalf("active Caddyfile missing sites import: %q", string(active))
	}
	snippet, err := os.ReadFile(filepath.Join(filepath.Dir(engine.cfg.CaddyfilePath), "sites", "env.caddy"))
	if err != nil {
		t.Fatalf("read active Caddy snippet: %v", err)
	}
	if string(snippet) != caddyfile {
		t.Fatalf("active Caddy snippet mismatch: %q", string(snippet))
	}
	logBytes, err := os.ReadFile(restartLog)
	if err != nil {
		t.Fatalf("restart command did not run: %v", err)
	}
	if strings.TrimSpace(string(logBytes)) != "restarted" {
		t.Fatalf("unexpected restart log %q", string(logBytes))
	}
}

func TestReloadCaddy_WaitsForReloadCommandToExist(t *testing.T) {
	dir := t.TempDir()
	disk, err := NewDiskState(filepath.Join(dir, "state"))
	if err != nil {
		t.Fatalf("NewDiskState: %v", err)
	}
	state := &ReleaseState{Seq: 1, EnvironmentID: "env", NodeID: "node", Status: StatusApplying}
	if err := disk.WriteRelease(state, "compose", "app.apps.example.com {\n\treverse_proxy 127.0.0.1:35000\n}\n"); err != nil {
		t.Fatalf("WriteRelease: %v", err)
	}

	reloadLog := filepath.Join(dir, "reload.log")
	reloadScript := filepath.Join(dir, "delayed-caddy")
	engine := NewEngine(disk, nil, EngineConfig{
		CaddyfilePath:      filepath.Join(dir, "active", "Caddyfile"),
		CaddyReloadCmd:     reloadScript + " " + reloadLog,
		CaddyReadyTimeout:  2 * time.Second,
		CaddyReadyInterval: 10 * time.Millisecond,
	})

	go func() {
		time.Sleep(50 * time.Millisecond)
		_ = os.WriteFile(reloadScript, []byte("#!/bin/sh\necho delayed > \"$1\"\n"), 0755)
	}()

	if err := engine.reloadCaddy(t.Context(), disk.CaddyfilePath(1)); err != nil {
		t.Fatalf("reloadCaddy: %v", err)
	}
	logBytes, err := os.ReadFile(reloadLog)
	if err != nil {
		t.Fatalf("reload command did not run: %v", err)
	}
	if strings.TrimSpace(string(logBytes)) != "delayed" {
		t.Fatalf("unexpected reload log %q", string(logBytes))
	}
}

func TestTeardownRemovesOnlyEnvironmentSnippetAndComposeProject(t *testing.T) {
	dir := t.TempDir()
	disk := newTestDiskState(t, dir)
	writeTeardownRelease(t, disk)

	activeDir := filepath.Join(dir, "active")
	sitesDir := filepath.Join(activeDir, "sites")
	seedCaddySites(t, sitesDir)

	composeLog := filepath.Join(dir, "compose.log")
	composeScript := filepath.Join(dir, "compose.sh")
	mustWriteTestFile(t, composeScript, "#!/bin/sh\nprintf '%s\\n' \"$@\" >> \"$COMPOSE_LOG\"\n", 0755)
	reloadLog := filepath.Join(dir, "reload.log")
	reloadScript := filepath.Join(dir, "reload.sh")
	mustWriteTestFile(t, reloadScript, "#!/bin/sh\necho reloaded > \"$1\"\n", 0755)
	t.Setenv("COMPOSE_LOG", composeLog)
	volumeMounter := &recordingVolumeMounter{}

	engine := NewEngine(disk, nil, EngineConfig{
		EnvironmentID:      "env-a",
		ComposeCmd:         composeScript,
		DockerCmd:          composeScript,
		ComposeProjectName: "sam-env-env-a",
		CaddyfilePath:      filepath.Join(activeDir, "Caddyfile"),
		CaddyReloadCmd:     reloadScript + " " + reloadLog,
		VolumeMounter:      volumeMounter,
	})

	if err := engine.Teardown(t.Context()); err != nil {
		t.Fatalf("Teardown: %v", err)
	}
	assertTeardownResult(t, disk, sitesDir, composeLog, reloadLog, volumeMounter)
}

func newTestDiskState(t *testing.T, dir string) *DiskState {
	t.Helper()
	disk, err := NewDiskState(filepath.Join(dir, "state"))
	if err != nil {
		t.Fatalf("NewDiskState: %v", err)
	}
	return disk
}

func writeTeardownRelease(t *testing.T, disk *DiskState) {
	t.Helper()
	state := &ReleaseState{
		Seq:              1,
		EnvironmentID:    "env-a",
		NodeID:           "node",
		Status:           StatusApplied,
		VolumeMountRoots: []string{"/mnt/sam-env-env-a/volumes/data"},
	}
	composeYAML := `services:
  web:
    image: nginx:latest
    volumes:
      - /mnt/sam-env-env-a/volumes/data/data:/usr/share/nginx/html
`
	if err := disk.WriteRelease(state, composeYAML, "env-a.apps.example.com {\n\treverse_proxy 127.0.0.1:35000\n}\n"); err != nil {
		t.Fatalf("WriteRelease: %v", err)
	}
	if err := disk.SetCurrent(1); err != nil {
		t.Fatalf("SetCurrent: %v", err)
	}
}

func seedCaddySites(t *testing.T, sitesDir string) {
	t.Helper()
	if err := os.MkdirAll(sitesDir, 0755); err != nil {
		t.Fatalf("mkdir sites: %v", err)
	}
	mustWriteTestFile(t, filepath.Join(sitesDir, "env-a.caddy"), "env-a", 0644)
	mustWriteTestFile(t, filepath.Join(sitesDir, "env-b.caddy"), "env-b", 0644)
}

func mustWriteTestFile(t *testing.T, path string, content string, perm os.FileMode) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), perm); err != nil {
		t.Fatalf("write %s: %v", path, err)
	}
}

func assertTeardownResult(
	t *testing.T,
	disk *DiskState,
	sitesDir string,
	composeLog string,
	reloadLog string,
	volumeMounter *recordingVolumeMounter,
) {
	t.Helper()
	if _, err := os.Stat(filepath.Join(sitesDir, "env-a.caddy")); !os.IsNotExist(err) {
		t.Fatalf("expected env-a snippet removed, stat err=%v", err)
	}
	if _, err := os.Stat(filepath.Join(sitesDir, "env-b.caddy")); err != nil {
		t.Fatalf("expected env-b snippet preserved: %v", err)
	}
	composeArgs, err := os.ReadFile(composeLog)
	if err != nil {
		t.Fatalf("read compose log: %v", err)
	}
	if !strings.Contains(string(composeArgs), "--project-name\nsam-env-env-a") || !strings.Contains(string(composeArgs), "\ndown\n") {
		t.Fatalf("expected compose down with project name, got:\n%s", composeArgs)
	}
	if _, err := os.ReadFile(reloadLog); err != nil {
		t.Fatalf("reload command did not run: %v", err)
	}
	currentSeq, err := disk.CurrentSeq()
	if err != nil {
		t.Fatalf("CurrentSeq: %v", err)
	}
	if currentSeq != 0 {
		t.Fatalf("expected teardown to clear current release, got seq %d", currentSeq)
	}
	if _, err := disk.ReadState(1); err != nil {
		t.Fatalf("teardown should preserve release metadata: %v", err)
	}
	if len(volumeMounter.teardownRoots) != 1 || volumeMounter.teardownRoots[0] != "/mnt/sam-env-env-a/volumes/data" {
		t.Fatalf("expected volume teardown for env-a data root, got %#v", volumeMounter.teardownRoots)
	}
}

type recordingVolumeMounter struct {
	mounted       []VolumeMount
	teardownRoots []string
}

func (m *recordingVolumeMounter) MountVolumes(_ context.Context, volumes []VolumeMount) error {
	m.mounted = append(m.mounted, volumes...)
	return nil
}

func (m *recordingVolumeMounter) TeardownMounts(_ context.Context, roots []string) error {
	m.teardownRoots = append(m.teardownRoots, roots...)
	return nil
}

func TestGenerateCaddySnippet_RejectsUnsafeRouteTargets(t *testing.T) {
	tests := []struct {
		name  string
		route RouteTarget
	}{
		{
			name: "hostname with caddyfile injection",
			route: RouteTarget{
				Hostname:      "app.example.com {\nrespond hacked\n}",
				Service:       "web",
				ContainerPort: 3000,
				HostPort:      35000,
			},
		},
		{
			name: "invalid host port",
			route: RouteTarget{
				Hostname:      "app.example.com",
				Service:       "web",
				ContainerPort: 3000,
				HostPort:      70000,
			},
		},
		{
			name: "invalid container port",
			route: RouteTarget{
				Hostname:      "app.example.com",
				Service:       "web",
				ContainerPort: 0,
				HostPort:      35000,
			},
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := GenerateCaddySnippet([]RouteTarget{tc.route}, false); err == nil {
				t.Fatal("expected invalid route target to be rejected")
			}
		})
	}
}
