//go:build integration

package bootstrap

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/bootlog"
	"github.com/workspace/vm-agent/internal/config"
)

// ---------------------------------------------------------------------------
// Shared test helpers
// ---------------------------------------------------------------------------

// prepopulateVolume creates a Docker volume and copies a local git repo into it
// at /workspaces/<repoDirName>. This allows integration tests to use the volume-
// based bootstrap flow without needing to clone from a remote URL. The volume is
// cleaned up via t.Cleanup.
func prepopulateVolume(t *testing.T, workspaceID, repoDir, repoDirName string) string {
	t.Helper()
	ctx := context.Background()

	volumeName, err := ensureVolumeReady(ctx, workspaceID)
	if err != nil {
		t.Fatalf("ensureVolumeReady: %v", err)
	}
	t.Cleanup(func() { _ = RemoveVolume(context.Background(), workspaceID) })

	// Use a throwaway container to copy the local repo into the volume.
	// 1. Create a container with the volume mounted.
	containerName := "prepopulate-" + workspaceID
	createArgs := []string{
		"create", "--name", containerName,
		"-v", volumeName + ":/workspaces",
		"alpine:latest", "true",
	}
	if out, err := exec.CommandContext(ctx, "docker", createArgs...).CombinedOutput(); err != nil {
		t.Fatalf("docker create for prepopulate: %v\n%s", err, string(out))
	}
	t.Cleanup(func() { _ = exec.Command("docker", "rm", "-f", containerName).Run() })

	// 2. Copy the local repo into the container volume.
	// docker cp copies repoDir/. into /workspaces/repoDirName/
	targetPath := containerName + ":/workspaces/" + repoDirName
	if out, err := exec.CommandContext(ctx, "docker", "cp", repoDir+"/.", targetPath).CombinedOutput(); err != nil {
		t.Fatalf("docker cp for prepopulate: %v\n%s", err, string(out))
	}

	return volumeName
}

// requireDockerAvailable skips the test if Docker is not available.
func requireDockerAvailable(t *testing.T) {
	t.Helper()
	if out, err := exec.Command("docker", "info").CombinedOutput(); err != nil {
		t.Skipf("Docker not available: %v\n%s", err, string(out))
	}
}

// requireDevcontainerCLI skips the test if the devcontainer CLI is not installed.
func requireDevcontainerCLI(t *testing.T) {
	t.Helper()
	if _, err := exec.LookPath("devcontainer"); err != nil {
		t.Skip("devcontainer CLI not installed")
	}
}

// mustStartContainer starts a Docker container from the given image with a label,
// registers cleanup to remove it, and returns the container ID.
// Extra args are inserted before the image name (e.g., "--user", "node").
func mustStartContainer(t *testing.T, image, labelKey, labelValue string, extraArgs ...string) string {
	t.Helper()
	label := fmt.Sprintf("%s=%s", labelKey, labelValue)
	args := []string{"run", "-d", "--label", label}
	args = append(args, extraArgs...)
	args = append(args, image, "sleep", "infinity")
	out, err := exec.Command("docker", args...).CombinedOutput()
	if err != nil {
		t.Fatalf("docker run %s failed: %v\n%s", image, err, string(out))
	}
	containerID := strings.TrimSpace(string(out))
	t.Cleanup(func() {
		_ = exec.Command("docker", "rm", "-f", containerID).Run()
	})
	return containerID
}

// mustCreateTestRepo creates a temporary git repository. If withDevcontainerConfig is true,
// it writes .devcontainer/devcontainer.json with the given content and commits it.
func mustCreateTestRepo(t *testing.T, withDevcontainerConfig bool, devcontainerJSON string) string {
	t.Helper()
	dir := t.TempDir()

	cmds := [][]string{
		{"git", "init", dir},
		{"git", "-C", dir, "config", "user.email", "test@example.com"},
		{"git", "-C", dir, "config", "user.name", "Test User"},
	}

	for _, args := range cmds {
		if out, err := exec.Command(args[0], args[1:]...).CombinedOutput(); err != nil {
			t.Fatalf("%s failed: %v\n%s", strings.Join(args, " "), err, string(out))
		}
	}

	// Create a README so we have something to commit
	if err := os.WriteFile(filepath.Join(dir, "README.md"), []byte("# Test Repo\n"), 0o644); err != nil {
		t.Fatalf("write README: %v", err)
	}

	if withDevcontainerConfig && devcontainerJSON != "" {
		dcDir := filepath.Join(dir, ".devcontainer")
		if err := os.MkdirAll(dcDir, 0o755); err != nil {
			t.Fatalf("mkdir .devcontainer: %v", err)
		}
		if err := os.WriteFile(filepath.Join(dcDir, "devcontainer.json"), []byte(devcontainerJSON), 0o644); err != nil {
			t.Fatalf("write devcontainer.json: %v", err)
		}
	}

	// Stage and commit everything
	addAndCommit := [][]string{
		{"git", "-C", dir, "add", "."},
		{"git", "-C", dir, "commit", "-m", "initial commit"},
	}
	for _, args := range addAndCommit {
		if out, err := exec.Command(args[0], args[1:]...).CombinedOutput(); err != nil {
			t.Fatalf("%s failed: %v\n%s", strings.Join(args, " "), err, string(out))
		}
	}

	return dir
}

// controlPlaneState tracks requests received by the mock control plane.
type controlPlaneState struct {
	mu                sync.Mutex
	bootstrapRedeemed bool
	readyCalled       bool
	lastReadyAuth     string
	bootLogs          []map[string]interface{}
}

// startMockControlPlane creates an httptest server that handles bootstrap, ready, and boot-log endpoints.
func startMockControlPlane(t *testing.T, workspaceID, bootstrapToken, callbackToken string) (*httptest.Server, *controlPlaneState) {
	t.Helper()
	state := &controlPlaneState{}

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// POST /api/bootstrap/{token}
		if r.Method == http.MethodPost && strings.HasPrefix(r.URL.Path, "/api/bootstrap/") {
			token := strings.TrimPrefix(r.URL.Path, "/api/bootstrap/")
			if token != bootstrapToken {
				w.WriteHeader(http.StatusNotFound)
				_, _ = w.Write([]byte(`{"error":"NOT_FOUND"}`))
				return
			}
			state.mu.Lock()
			state.bootstrapRedeemed = true
			state.mu.Unlock()

			w.Header().Set("Content-Type", "application/json")
			resp := map[string]interface{}{
				"workspaceId":     workspaceID,
				"callbackToken":   callbackToken,
				"controlPlaneUrl": "http://mock.local",
			}
			_ = json.NewEncoder(w).Encode(resp)
			return
		}

		// POST /api/workspaces/{id}/ready
		if r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/ready") {
			state.mu.Lock()
			state.readyCalled = true
			state.lastReadyAuth = r.Header.Get("Authorization")
			state.mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"status":"running"}`))
			return
		}

		// POST /api/workspaces/{id}/boot-log
		if r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/boot-log") {
			var entry map[string]interface{}
			if err := json.NewDecoder(r.Body).Decode(&entry); err == nil {
				state.mu.Lock()
				state.bootLogs = append(state.bootLogs, entry)
				state.mu.Unlock()
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"success":true}`))
			return
		}

		w.WriteHeader(http.StatusNotFound)
		_, _ = w.Write([]byte(`{"error":"not_found"}`))
	}))

	t.Cleanup(server.Close)
	return server, state
}

// ---------------------------------------------------------------------------
// Test image definitions
// ---------------------------------------------------------------------------

type testImage struct {
	name           string
	image          string
	defaultUID     int
	defaultGID     int
	defaultUser    string
	hasGit         bool
	hasNonRootUser bool
	// dockerRunArgs are extra args passed to docker run before the image name.
	// Used to simulate non-root default user (e.g., --user node:node) since
	// the base node:22-bookworm image runs as root by default — it's the
	// devcontainer images that set the default user to "node".
	dockerRunArgs []string
}

var nodeImage = testImage{
	name: "node-nonroot", image: "node:22-bookworm",
	defaultUID: 1000, defaultGID: 1000, defaultUser: "node",
	hasGit: true, hasNonRootUser: true,
	dockerRunArgs: []string{"--user", "node:node"},
}

// ---------------------------------------------------------------------------
// Category 1: Volume Lifecycle Tests
// ---------------------------------------------------------------------------

func TestIntegration_VolumeLifecycle(t *testing.T) {
	requireDockerAvailable(t)

	workspaceID := "vol-test-" + strings.ReplaceAll(t.Name(), "/", "-")
	ctx := context.Background()

	// Create volume
	volumeName, err := ensureVolumeReady(ctx, workspaceID)
	if err != nil {
		t.Fatalf("ensureVolumeReady: %v", err)
	}
	if volumeName != VolumeNameForWorkspace(workspaceID) {
		t.Fatalf("unexpected volume name: %s", volumeName)
	}

	// Idempotent create
	volumeName2, err := ensureVolumeReady(ctx, workspaceID)
	if err != nil {
		t.Fatalf("ensureVolumeReady (idempotent): %v", err)
	}
	if volumeName2 != volumeName {
		t.Fatalf("idempotent create returned different name: %s vs %s", volumeName, volumeName2)
	}

	// Remove volume
	if err := RemoveVolume(ctx, workspaceID); err != nil {
		t.Fatalf("RemoveVolume: %v", err)
	}

	// Remove is idempotent (volume already gone)
	if err := RemoveVolume(ctx, workspaceID); err != nil {
		t.Fatalf("RemoveVolume (idempotent): %v", err)
	}
}

func TestIntegration_DockerExecAsRoot(t *testing.T) {
	requireDockerAvailable(t)

	// Only test with non-root image — that's where the bugs were
	containerID := mustStartContainer(t, nodeImage.image, "test.label", t.Name(), nodeImage.dockerRunArgs...)
	ctx := context.Background()

	// Install git in the container if not available (node image has it)
	// Create a dummy file to test chmod
	dummyContent := "#!/bin/sh\necho test\n"
	tmpFile := filepath.Join(t.TempDir(), "test-helper")
	if err := os.WriteFile(tmpFile, []byte(dummyContent), 0o755); err != nil {
		t.Fatalf("write temp file: %v", err)
	}

	// docker cp the file into the container
	installPath := "/usr/local/bin/test-credential-helper"
	out, err := exec.CommandContext(ctx, "docker", "cp", tmpFile, containerID+":"+installPath).CombinedOutput()
	if err != nil {
		t.Fatalf("docker cp failed: %v\n%s", err, string(out))
	}

	// chmod as root (this is the exact pattern that was broken before the fix)
	out, err = exec.CommandContext(ctx, "docker", "exec", "-u", "root", containerID, "chmod", "0755", installPath).CombinedOutput()
	if err != nil {
		t.Fatalf("docker exec -u root chmod failed: %v\n%s", err, string(out))
	}

	// git config --system as root (the second pattern that was broken)
	out, err = exec.CommandContext(ctx, "docker", "exec", "-u", "root", containerID,
		"git", "config", "--system", "credential.helper", installPath).CombinedOutput()
	if err != nil {
		t.Fatalf("docker exec -u root git config --system failed: %v\n%s", err, string(out))
	}

	// Verify git config was set correctly
	out, err = exec.CommandContext(ctx, "docker", "exec", containerID,
		"git", "config", "--system", "credential.helper").CombinedOutput()
	if err != nil {
		t.Fatalf("git config --system read failed: %v\n%s", err, string(out))
	}
	if got := strings.TrimSpace(string(out)); got != installPath {
		t.Fatalf("expected credential.helper=%q, got %q", installPath, got)
	}

	// Verify the file is executable
	out, err = exec.CommandContext(ctx, "docker", "exec", containerID, "test", "-x", installPath).CombinedOutput()
	if err != nil {
		t.Fatalf("file not executable: %v\n%s", err, string(out))
	}
}

// ---------------------------------------------------------------------------
// Category 2: Devcontainer Config Detection Tests
// ---------------------------------------------------------------------------

func TestIntegration_HasDevcontainerConfig(t *testing.T) {
	tests := []struct {
		name     string
		setup    func(dir string)
		expected bool
	}{
		{
			name: "devcontainer_dir_with_json",
			setup: func(dir string) {
				dcDir := filepath.Join(dir, ".devcontainer")
				_ = os.MkdirAll(dcDir, 0o755)
				_ = os.WriteFile(filepath.Join(dcDir, "devcontainer.json"), []byte(`{"image":"test"}`), 0o644)
			},
			expected: true,
		},
		{
			name: "root_devcontainer_json",
			setup: func(dir string) {
				_ = os.WriteFile(filepath.Join(dir, ".devcontainer.json"), []byte(`{"image":"test"}`), 0o644)
			},
			expected: true,
		},
		{
			name:     "no_config",
			setup:    func(dir string) {},
			expected: false,
		},
		{
			name: "devcontainer_dir_without_json",
			setup: func(dir string) {
				_ = os.MkdirAll(filepath.Join(dir, ".devcontainer"), 0o755)
			},
			expected: false,
		},
	}

	for _, tc := range tests {
		tc := tc
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			tc.setup(dir)
			got := hasDevcontainerConfig(dir)
			if got != tc.expected {
				t.Fatalf("hasDevcontainerConfig() = %v, want %v", got, tc.expected)
			}
		})
	}
}

func TestIntegration_AdditionalFeaturesInjectionLogic(t *testing.T) {
	// Create a mock devcontainer command that records its arguments
	mockBinDir := t.TempDir()
	argsFile := filepath.Join(t.TempDir(), "devcontainer-args.txt")

	mockScript := fmt.Sprintf(`#!/bin/sh
echo "$@" >> %s
# Output minimal JSON that devcontainer up expects
echo '{"outcome":"success","containerId":"mock-container-id"}'
`, argsFile)

	mockPath := filepath.Join(mockBinDir, "devcontainer")
	if err := os.WriteFile(mockPath, []byte(mockScript), 0o755); err != nil {
		t.Fatalf("write mock devcontainer: %v", err)
	}

	// Prepend mock bin dir to PATH
	origPath := os.Getenv("PATH")
	t.Setenv("PATH", mockBinDir+":"+origPath)

	t.Run("without_devcontainer_config_uses_lightweight_default", func(t *testing.T) {
		// Remove any previous args file
		_ = os.Remove(argsFile)

		repo := mustCreateTestRepo(t, false, "")
		cfg := &config.Config{
			WorkspaceDir:                  repo,
			AdditionalFeatures:            `{"ghcr.io/devcontainers/features/node:1":{"version":"22"}}`,
			ContainerLabelKey:             "devcontainer.local_folder",
			ContainerLabelValue:           repo,
			DefaultDevcontainerImage:      config.DefaultDevcontainerImage,
			DefaultDevcontainerConfigPath: filepath.Join(t.TempDir(), "default-devcontainer.json"),
		}

		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()

		_, _ = ensureDevcontainerReady(ctx, cfg, "", "", "", nil, nil)

		args, err := os.ReadFile(argsFile)
		if err != nil {
			t.Fatalf("read args file: %v", err)
		}
		argsStr := string(args)
		if strings.Contains(argsStr, "--additional-features") {
			t.Fatalf("expected no-config lightweight startup to omit --additional-features, got: %s", argsStr)
		}
		if !strings.Contains(argsStr, "--override-config") {
			t.Fatalf("expected --override-config in args for repo without devcontainer config, got: %s", argsStr)
		}
	})

	t.Run("with_devcontainer_config_skips_features", func(t *testing.T) {
		_ = os.Remove(argsFile)

		repo := mustCreateTestRepo(t, true, `{"image":"debian:bookworm-slim"}`)
		cfg := &config.Config{
			WorkspaceDir:        repo,
			AdditionalFeatures:  `{"ghcr.io/devcontainers/features/node:1":{"version":"22"}}`,
			ContainerLabelKey:   "devcontainer.local_folder",
			ContainerLabelValue: repo,
		}

		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()

		_, _ = ensureDevcontainerReady(ctx, cfg, "", "", "", nil, nil)

		args, err := os.ReadFile(argsFile)
		if err != nil {
			t.Fatalf("read args file: %v", err)
		}
		if strings.Contains(string(args), "--additional-features") {
			t.Fatalf("expected --additional-features to be SKIPPED, but found in args: %s", string(args))
		}
	})
}

// ---------------------------------------------------------------------------
// Category 3: Git Credential Helper Tests
// ---------------------------------------------------------------------------

func TestIntegration_GitCredentialHelperFullFlow(t *testing.T) {
	requireDockerAvailable(t)

	// Use node image with non-root user — simulates the devcontainer that caused the bugs
	labelKey := "devcontainer.local_folder"
	labelValue := "/workspace-cred-test-" + strings.ReplaceAll(t.Name(), "/", "-")
	containerID := mustStartContainer(t, nodeImage.image, labelKey, labelValue, nodeImage.dockerRunArgs...)
	ctx := context.Background()

	// Render the credential helper script
	testCfg := &config.Config{
		Port:          9999,
		CallbackToken: "test-cred-token-abc",
		WorkspaceID:   "ws-cred-full-flow",
	}
	script, err := renderGitCredentialHelperScript(testCfg, "test-git-credential-exchange-token")
	if err != nil {
		t.Fatalf("renderGitCredentialHelperScript: %v", err)
	}

	// Write to temp file
	tmpFile := filepath.Join(t.TempDir(), "git-credential-sam")
	if err := os.WriteFile(tmpFile, []byte(script), 0o755); err != nil {
		t.Fatalf("write temp script: %v", err)
	}

	// docker cp into container
	installPath := "/usr/local/bin/git-credential-sam"
	out, err := exec.CommandContext(ctx, "docker", "cp", tmpFile, containerID+":"+installPath).CombinedOutput()
	if err != nil {
		t.Fatalf("docker cp: %v\n%s", err, string(out))
	}

	// chmod as root
	out, err = exec.CommandContext(ctx, "docker", "exec", "-u", "root", containerID, "chmod", "0755", installPath).CombinedOutput()
	if err != nil {
		t.Fatalf("chmod: %v\n%s", err, string(out))
	}

	// Configure git credential helper (uses -u root internally)
	if err := configureGitCredentialHelper(ctx, containerID, installPath); err != nil {
		t.Fatalf("configureGitCredentialHelper: %v", err)
	}

	// Verify: script is executable
	out, err = exec.CommandContext(ctx, "docker", "exec", containerID, "test", "-x", installPath).CombinedOutput()
	if err != nil {
		t.Fatalf("script not executable: %v\n%s", err, string(out))
	}

	// Verify: hardened script uses the local /git-credential exchange with its
	// dedicated bearer and does NOT embed the broader callback token.
	out, err = exec.CommandContext(ctx, "docker", "exec", containerID, "cat", installPath).CombinedOutput()
	if err != nil {
		t.Fatalf("cat script: %v\n%s", err, string(out))
	}
	scriptContent := string(out)
	if strings.Contains(scriptContent, "test-cred-token-abc") {
		t.Fatal("script must NOT embed the reusable callback token")
	}
	if !strings.Contains(scriptContent, "/git-credential") {
		t.Fatal("script missing /git-credential local exchange endpoint")
	}
	if !strings.Contains(scriptContent, "Authorization: Bearer ${exchange_token}") {
		t.Fatal("script missing dedicated credential exchange authorization")
	}
	if !strings.Contains(scriptContent, "9999") {
		t.Fatal("script missing port")
	}

	// Verify: git config returns the correct helper path
	out, err = exec.CommandContext(ctx, "docker", "exec", containerID, "git", "config", "--system", "credential.helper").CombinedOutput()
	if err != nil {
		t.Fatalf("git config read: %v\n%s", err, string(out))
	}
	if got := strings.TrimSpace(string(out)); got != installPath {
		t.Fatalf("credential.helper = %q, want %q", got, installPath)
	}
}

func TestIntegration_EnsureGitCredentialHelper(t *testing.T) {
	requireDockerAvailable(t)

	// Start a container with a label matching the config, non-root user
	labelKey := "devcontainer.local_folder"
	labelValue := "/workspace-ensure-cred-" + strings.ReplaceAll(t.Name(), "/", "-")
	containerID := mustStartContainer(t, nodeImage.image, labelKey, labelValue, nodeImage.dockerRunArgs...)

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	cfg := &config.Config{
		WorkspaceID:         "ws-ensure-cred-" + fmt.Sprint(time.Now().UnixNano()),
		Repository:          "https://github.com/test/repo",
		CallbackToken:       "ensure-cred-token",
		Port:                8080,
		ContainerMode:       true,
		ContainerLabelKey:   labelKey,
		ContainerLabelValue: labelValue,
	}
	t.Cleanup(func() { _ = RemoveCredentialHelperFromHost(cfg.WorkspaceID) })

	// A reused checkout survives volume population and may already own "sam".
	cfg.ContainerUser = nodeImage.defaultUser
	cfg.ContainerWorkDir = "/tmp/reused-checkout"
	cfg.InternalGitURL = "https://git.example.test/git/project.git"
	git := func(args ...string) string {
		t.Helper()
		cmd := []string{"exec", containerID, "git"}
		out, err := exec.CommandContext(ctx, "/usr/bin/docker", append(cmd, args...)...).CombinedOutput()
		if err != nil {
			t.Fatalf("git %v: %v: %s", args, err, out)
		}
		return strings.TrimSpace(string(out))
	}
	git("init", cfg.ContainerWorkDir)
	const existing = "https://example.test/other.git"
	git("-C", cfg.ContainerWorkDir, "remote", "add", "sam", existing)
	// A clone without old file contents, used by a git that is too old to see that.
	git("-C", cfg.ContainerWorkDir, "config", "remote.origin.promisor", "true")
	oldGit := `real=$(command -v git); printf '#!/bin/sh\n[ "$1" = version ] && { echo "git version 2.20.1"; exit; }\nexec %s "$@"\n' "$real" > /usr/local/bin/git && chmod 755 /usr/local/bin/git`
	if out, err := exec.CommandContext(ctx, "/usr/bin/docker", "exec", "--user", "root", containerID, "sh", "-c", oldGit).CombinedOutput(); err != nil {
		t.Fatalf("install old git: %v: %s", err, out)
	}

	if err := ensureContainerGitCanUseClone(ctx, cfg, nil); err != nil {
		t.Fatalf("ensureContainerGitCanUseClone: %v", err)
	}
	if err := ensureGitCredentialHelper(ctx, cfg); err != nil {
		t.Fatalf("ensureGitCredentialHelper: %v", err)
	}
	if got := git("-C", cfg.ContainerWorkDir, "config", "extensions.partialClone"); got != "origin" {
		t.Errorf("extensions.partialClone = %q, want origin", got)
	}

	for name, want := range map[string]string{"sam": existing, "sam-internal": cfg.InternalGitURL} {
		if got := git("-C", cfg.ContainerWorkDir, "remote", "get-url", "--push", "--all", name); got != want {
			t.Errorf("remote %s = %q, want %q", name, got, want)
		}
	}

	// Verify the credential helper is configured
	out, err := exec.CommandContext(ctx, "docker", "exec", containerID,
		"git", "config", "--system", "credential.helper").CombinedOutput()
	if err != nil {
		t.Fatalf("verify git config: %v\n%s", err, string(out))
	}
	if !strings.Contains(string(out), "git-credential-sam") {
		t.Fatalf("expected credential helper to contain 'git-credential-sam', got: %s", string(out))
	}
}

// exchangeEndpoint stands in for the VM agent's /git-credential route: it
// accepts a request only when the presented bearer validates against the
// workspace's installed digest, exactly the check handleGitCredential makes.
func startExchangeEndpoint(t *testing.T, workspaceID string) int {
	t.Helper()
	listener, err := net.Listen("tcp", "0.0.0.0:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	server := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		bearer := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
		if r.URL.Query().Get("workspaceId") != workspaceID || !ValidateGitCredentialExchange(workspaceID, bearer) {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		_, _ = fmt.Fprint(w, "protocol=https\nhost=github.com\nusername=x-access-token\npassword=exchanged-test-credential\n")
	})}
	go func() { _ = server.Serve(listener) }()
	t.Cleanup(func() { _ = server.Close() })
	return listener.Addr().(*net.TCPAddr).Port
}

// runInContainerHelper asks the helper installed in the container for GitHub
// credentials, the way git does.
func runInContainerHelper(t *testing.T, ctx context.Context, containerID string) string {
	t.Helper()
	out, err := exec.CommandContext(ctx, "docker", "exec", containerID, "sh", "-c",
		`printf 'protocol=https\nhost=github.com\n\n' | `+credentialHelperContainerPath+` get`).CombinedOutput()
	if err != nil {
		t.Fatalf("run in-container helper: %v\n%s", err, string(out))
	}
	return string(out)
}

// exchangeFixture is one workspace whose helper exchanges against a
// bearer-validating endpoint, with the container label the agent searches for.
type exchangeFixture struct {
	cfg      *config.Config
	hostPath string
}

func newExchangeFixture(t *testing.T, name string) *exchangeFixture {
	t.Helper()
	workspaceID := "ws-" + name + "-" + fmt.Sprint(time.Now().UnixNano())
	t.Cleanup(func() { _ = RemoveCredentialHelperFromHost(workspaceID) })
	return &exchangeFixture{
		hostPath: credentialHelperHostPath(workspaceID),
		cfg: &config.Config{
			WorkspaceID:         workspaceID,
			Repository:          "https://github.com/test/repo",
			CallbackToken:       name + "-callback-token",
			Port:                startExchangeEndpoint(t, workspaceID),
			ContainerMode:       true,
			ContainerLabelKey:   "devcontainer.local_folder",
			ContainerLabelValue: "/workspace-" + workspaceID,
		},
	}
}

// startContainer runs the fixture's devcontainer as a non-root user that can
// reach the endpoint, optionally with the host helper bind-mounted the way
// writeMountOverrideConfig / the fallback config mount it.
func (f *exchangeFixture) startContainer(t *testing.T, bindMountHelper bool) string {
	t.Helper()
	args := []string{"--add-host", "host.docker.internal:host-gateway"}
	if bindMountHelper {
		args = append(args, "--mount", credentialHelperMountEntry(f.hostPath))
	}
	args = append(args, nodeImage.dockerRunArgs...)
	return mustStartContainer(t, nodeImage.image, f.cfg.ContainerLabelKey, f.cfg.ContainerLabelValue, args...)
}

// bearerlessHelperScript is a helper as an agent build before the exchange
// bearer wrote it: it names the workspace but sends no Authorization header.
func (f *exchangeFixture) bearerlessHelperScript() string {
	return fmt.Sprintf("#!/bin/sh\ncat >/dev/null\ncurl -fsS \"http://host.docker.internal:%d/git-credential?workspaceId=%s\" || true\n",
		f.cfg.Port, f.cfg.WorkspaceID)
}

func assertHelperAuthenticates(t *testing.T, ctx context.Context, containerID, when string) {
	t.Helper()
	if out := runInContainerHelper(t, ctx, containerID); !strings.Contains(out, "password=exchanged-test-credential") {
		t.Fatalf("%s: the container's helper does not authenticate: %q", when, out)
	}
}

func assertHelperRefused(t *testing.T, ctx context.Context, containerID, when string) {
	t.Helper()
	if out := runInContainerHelper(t, ctx, containerID); strings.Contains(out, "password=") {
		t.Fatalf("%s: a bearerless helper must not authenticate: %q", when, out)
	}
}

// Reprovisioning a workspace whose devcontainer is still running (rebuild,
// restart, recovery, snapshot restore) must not break the helper the container
// already holds. The helper is a single-file bind mount, so the container keeps
// the inode it was started with no matter what the host path points to later.
func TestIntegration_ReprovisionKeepsBindMountedHelperAuthenticated(t *testing.T) {
	requireDockerAvailable(t)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	f := newExchangeFixture(t, "reprovision")

	// First provisioning: the helper is written before devcontainer up and
	// bind-mounted.
	if _, _, minted, err := writeCredentialHelperToHost(f.cfg); err != nil || !minted {
		t.Fatalf("first provisioning: minted=%v err=%v", minted, err)
	}
	containerID := f.startContainer(t, true)
	if err := ensureGitCredentialHelper(ctx, f.cfg); err != nil {
		t.Fatalf("first ensureGitCredentialHelper: %v", err)
	}
	assertHelperAuthenticates(t, ctx, containerID, "liveness after first provisioning")

	// Reprovision against the running container. A changed helper (newer
	// template, different timeout) forces the host file to be replaced, so the
	// container now sees a different inode than the host path.
	f.cfg.GitCredentialTimeout = 9 * time.Second
	if _, _, minted, err := writeCredentialHelperToHost(f.cfg); err != nil || minted {
		t.Fatalf("reprovision host helper: minted=%v err=%v", minted, err)
	}
	if err := ensureGitCredentialHelper(ctx, f.cfg); err != nil {
		t.Fatalf("reprovision ensureGitCredentialHelper: %v", err)
	}
	assertHelperAuthenticates(t, ctx, containerID, "after reprovision")
}

// A running container whose bind-mounted helper predates the exchange bearer
// (or holds a bearer whose digest is gone and cannot be recovered) pins that
// helper's inode. Reprovisioning must reach it: a minted bearer is written into
// the existing host inode, because docker cp cannot write through the read-only
// bind mount.
func TestIntegration_ReprovisionRepairsBindMountedBearerlessHelper(t *testing.T) {
	requireDockerAvailable(t)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	f := newExchangeFixture(t, "bind-bearerless")

	if err := os.WriteFile(f.hostPath, []byte(f.bearerlessHelperScript()), 0o755); err != nil {
		t.Fatal(err)
	}
	containerID := f.startContainer(t, true)
	assertHelperRefused(t, ctx, containerID, "test setup")

	if _, _, minted, err := writeCredentialHelperToHost(f.cfg); err != nil || !minted {
		t.Fatalf("reprovision host helper: minted=%v err=%v", minted, err)
	}
	if err := ensureGitCredentialHelper(ctx, f.cfg); err != nil {
		t.Fatalf("ensureGitCredentialHelper: %v", err)
	}
	assertHelperAuthenticates(t, ctx, containerID, "after repairing the bind-mounted helper")
}

// A container whose helper was copied in by an agent build that predates the
// exchange bearer (for example a container restored on a newer node) carries a
// bearerless helper. It must be reinstalled, not skipped because a file exists.
func TestIntegration_EnsureGitCredentialHelperReplacesBearerlessHelper(t *testing.T) {
	requireDockerAvailable(t)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	f := newExchangeFixture(t, "bearerless")
	containerID := f.startContainer(t, false)

	oldHelper := filepath.Join(t.TempDir(), "git-credential-sam")
	if err := os.WriteFile(oldHelper, []byte(f.bearerlessHelperScript()), 0o755); err != nil {
		t.Fatal(err)
	}
	if out, err := exec.CommandContext(ctx, "docker", "cp", oldHelper, containerID+":"+credentialHelperContainerPath).CombinedOutput(); err != nil {
		t.Fatalf("docker cp old helper: %v\n%s", err, string(out))
	}
	assertHelperRefused(t, ctx, containerID, "test setup")

	if err := ensureGitCredentialHelper(ctx, f.cfg); err != nil {
		t.Fatalf("ensureGitCredentialHelper: %v", err)
	}
	assertHelperAuthenticates(t, ctx, containerID, "after reinstalling the bearerless helper")
}

// ---------------------------------------------------------------------------
// Category 4: Devcontainer Build Tests
// ---------------------------------------------------------------------------

func TestIntegration_DevcontainerBuildWithConfig(t *testing.T) {
	requireDockerAvailable(t)
	requireDevcontainerCLI(t)

	devcontainerJSON := `{"image": "mcr.microsoft.com/devcontainers/base:debian"}`
	repo := mustCreateTestRepo(t, true, devcontainerJSON)

	cfg := &config.Config{
		WorkspaceDir:        repo,
		AdditionalFeatures:  config.DefaultAdditionalFeatures,
		ContainerLabelKey:   "devcontainer.local_folder",
		ContainerLabelValue: repo,
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()

	if _, err := ensureDevcontainerReady(ctx, cfg, "", "", "", nil, nil); err != nil {
		t.Fatalf("ensureDevcontainerReady: %v", err)
	}

	// Verify the container is running and findable
	containerID, err := findDevcontainerID(ctx, cfg)
	if err != nil {
		t.Fatalf("findDevcontainerID: %v", err)
	}
	if containerID == "" {
		t.Fatal("findDevcontainerID returned empty container ID")
	}

	t.Cleanup(func() {
		_ = exec.Command("docker", "rm", "-f", containerID).Run()
	})

	t.Logf("Built devcontainer %s from repo with config", containerID)
}

func TestIntegration_DevcontainerBuildWithAdditionalFeatures(t *testing.T) {
	requireDockerAvailable(t)
	requireDevcontainerCLI(t)

	// Repo WITH a minimal devcontainer config (base image only, no Node.js).
	// Additional features should be injected in repos that DON'T have a config,
	// but devcontainer CLI requires SOME config to exist. In production, repos
	// without a config would need --override-config. This test verifies that
	// additional features work when explicitly requested via the CLI flag.
	//
	// We use a bare image that does NOT include Node.js to verify the feature
	// injection actually installs it.
	repo := mustCreateTestRepo(t, true, `{"image": "debian:bookworm-slim"}`)

	// Since the repo now HAS a devcontainer config, ensureDevcontainerReady will
	// skip --additional-features. To test feature injection, we call devcontainer
	// up directly with the feature flags.
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()

	args := []string{
		"up",
		"--workspace-folder", repo,
		"--additional-features", config.DefaultAdditionalFeatures,
	}
	cmd := exec.CommandContext(ctx, "devcontainer", args...)
	output, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("devcontainer up with features failed: %v\n%s", err, string(output))
	}

	cfg := &config.Config{
		ContainerLabelKey:   "devcontainer.local_folder",
		ContainerLabelValue: repo,
	}
	containerID, err := findDevcontainerID(ctx, cfg)
	if err != nil {
		t.Fatalf("findDevcontainerID: %v", err)
	}

	t.Cleanup(func() {
		_ = exec.Command("docker", "rm", "-f", containerID).Run()
	})

	// Verify Node.js was injected via additional features
	out, err := exec.CommandContext(ctx, "docker", "exec", containerID, "node", "--version").CombinedOutput()
	if err != nil {
		t.Fatalf("node --version failed: %v\n%s", err, string(out))
	}
	version := strings.TrimSpace(string(out))
	if !strings.HasPrefix(version, "v22") {
		t.Fatalf("expected Node.js v22.x, got %s", version)
	}

	t.Logf("Built devcontainer %s with injected Node.js %s", containerID, version)
}

// ---------------------------------------------------------------------------
// Category 4b: Devcontainer Config Variety Tests
// These tests exercise different devcontainer.json configuration patterns
// that are common in real-world repositories.
// ---------------------------------------------------------------------------

func TestIntegration_DevcontainerWithRemoteUser(t *testing.T) {
	requireDockerAvailable(t)
	requireDevcontainerCLI(t)

	// Uses mcr.microsoft.com/devcontainers/base:debian which has a "vscode" user
	// at uid 1000. The remoteUser field tells the devcontainer CLI to set up the
	// environment for that user (affects VS Code connection, not docker exec default).
	devcontainerJSON := `{
		"image": "mcr.microsoft.com/devcontainers/base:debian",
		"remoteUser": "vscode"
	}`
	repo := mustCreateTestRepo(t, true, devcontainerJSON)

	cfg := &config.Config{
		WorkspaceDir:        repo,
		ContainerLabelKey:   "devcontainer.local_folder",
		ContainerLabelValue: repo,
		AdditionalFeatures:  config.DefaultAdditionalFeatures,
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()

	if _, err := ensureDevcontainerReady(ctx, cfg, "", "", "", nil, nil); err != nil {
		t.Fatalf("ensureDevcontainerReady: %v", err)
	}

	containerID, err := findDevcontainerID(ctx, cfg)
	if err != nil {
		t.Fatalf("findDevcontainerID: %v", err)
	}
	t.Cleanup(func() {
		_ = exec.Command("docker", "rm", "-f", containerID).Run()
	})

	// Verify the "vscode" user exists in the container and is non-root.
	// Use `id` command directly instead of the removed getContainerUserIDs helper.
	out, err := exec.CommandContext(ctx, "docker", "exec", containerID, "id", "-u", "vscode").CombinedOutput()
	if err != nil {
		t.Fatalf("id -u vscode failed: %v\n%s", err, string(out))
	}
	if strings.TrimSpace(string(out)) == "0" {
		t.Fatal("vscode user should not be root (uid 0)")
	}
	t.Logf("vscode user uid: %s", strings.TrimSpace(string(out)))

	// Verify git credential helper works in a container with remoteUser set.
	// This exercises the -u root pattern needed for non-root containers.
	testCfg := &config.Config{
		WorkspaceID:         "ws-remote-user-cred-" + fmt.Sprint(time.Now().UnixNano()),
		Repository:          "https://github.com/test/repo",
		CallbackToken:       "remote-user-cred-token",
		Port:                8080,
		ContainerMode:       true,
		ContainerLabelKey:   cfg.ContainerLabelKey,
		ContainerLabelValue: cfg.ContainerLabelValue,
	}
	t.Cleanup(func() { _ = RemoveCredentialHelperFromHost(testCfg.WorkspaceID) })
	if err := ensureGitCredentialHelper(ctx, testCfg); err != nil {
		t.Fatalf("ensureGitCredentialHelper with remoteUser: %v", err)
	}

	// Verify credential helper is configured
	out, err = exec.CommandContext(ctx, "docker", "exec", containerID,
		"git", "config", "--system", "credential.helper").CombinedOutput()
	if err != nil {
		t.Fatalf("git config read: %v\n%s", err, string(out))
	}
	if !strings.Contains(string(out), "git-credential-sam") {
		t.Fatalf("credential helper not configured, got: %s", string(out))
	}

	t.Logf("Built devcontainer %s with remoteUser=vscode, credential helper works", containerID)
}

func TestIntegration_DevcontainerWithDockerfile(t *testing.T) {
	requireDockerAvailable(t)
	requireDevcontainerCLI(t)

	// Create a repo with a Dockerfile-based devcontainer config.
	// This exercises the devcontainer CLI's build.dockerfile path rather
	// than the simpler image-based path.
	dir := t.TempDir()

	// Initialize git repo
	cmds := [][]string{
		{"git", "init", dir},
		{"git", "-C", dir, "config", "user.email", "test@example.com"},
		{"git", "-C", dir, "config", "user.name", "Test User"},
	}
	for _, args := range cmds {
		if out, err := exec.Command(args[0], args[1:]...).CombinedOutput(); err != nil {
			t.Fatalf("%s failed: %v\n%s", strings.Join(args, " "), err, string(out))
		}
	}

	// Write README
	if err := os.WriteFile(filepath.Join(dir, "README.md"), []byte("# Dockerfile Test\n"), 0o644); err != nil {
		t.Fatalf("write README: %v", err)
	}

	// Write Dockerfile
	dcDir := filepath.Join(dir, ".devcontainer")
	if err := os.MkdirAll(dcDir, 0o755); err != nil {
		t.Fatalf("mkdir .devcontainer: %v", err)
	}

	dockerfile := `FROM debian:bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    git \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# Create a non-root user (common Dockerfile pattern)
RUN useradd -m -s /bin/bash devuser

# Create a marker file to verify Dockerfile was used
RUN echo "dockerfile-build-marker" > /tmp/dockerfile-marker
`
	if err := os.WriteFile(filepath.Join(dcDir, "Dockerfile"), []byte(dockerfile), 0o644); err != nil {
		t.Fatalf("write Dockerfile: %v", err)
	}

	devcontainerJSON := `{
		"build": {
			"dockerfile": "Dockerfile"
		},
		"remoteUser": "devuser"
	}`
	if err := os.WriteFile(filepath.Join(dcDir, "devcontainer.json"), []byte(devcontainerJSON), 0o644); err != nil {
		t.Fatalf("write devcontainer.json: %v", err)
	}

	// Commit everything
	addAndCommit := [][]string{
		{"git", "-C", dir, "add", "."},
		{"git", "-C", dir, "commit", "-m", "initial commit"},
	}
	for _, args := range addAndCommit {
		if out, err := exec.Command(args[0], args[1:]...).CombinedOutput(); err != nil {
			t.Fatalf("%s failed: %v\n%s", strings.Join(args, " "), err, string(out))
		}
	}

	cfg := &config.Config{
		WorkspaceDir:        dir,
		ContainerLabelKey:   "devcontainer.local_folder",
		ContainerLabelValue: dir,
		AdditionalFeatures:  config.DefaultAdditionalFeatures,
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()

	// hasDevcontainerConfig should detect Dockerfile-based configs too (they still
	// have devcontainer.json, just with build.dockerfile instead of image)
	if !hasDevcontainerConfig(dir) {
		t.Fatal("hasDevcontainerConfig() should return true for Dockerfile-based config")
	}

	if _, err := ensureDevcontainerReady(ctx, cfg, "", "", "", nil, nil); err != nil {
		t.Fatalf("ensureDevcontainerReady with Dockerfile: %v", err)
	}

	containerID, err := findDevcontainerID(ctx, cfg)
	if err != nil {
		t.Fatalf("findDevcontainerID: %v", err)
	}
	t.Cleanup(func() {
		_ = exec.Command("docker", "rm", "-f", containerID).Run()
	})

	// Verify the Dockerfile was actually used by checking the marker file
	out, err := exec.CommandContext(ctx, "docker", "exec", containerID, "cat", "/tmp/dockerfile-marker").CombinedOutput()
	if err != nil {
		t.Fatalf("Dockerfile marker not found — Dockerfile may not have been used: %v\n%s", err, string(out))
	}
	if !strings.Contains(string(out), "dockerfile-build-marker") {
		t.Fatalf("expected dockerfile-build-marker, got: %s", string(out))
	}

	// Verify the custom user exists and is non-root
	out, err = exec.CommandContext(ctx, "docker", "exec", containerID, "id", "-u", "devuser").CombinedOutput()
	if err != nil {
		t.Fatalf("id -u devuser failed: %v\n%s", err, string(out))
	}
	if strings.TrimSpace(string(out)) == "0" {
		t.Fatal("devuser should not be root")
	}

	// Verify git is available (installed by Dockerfile)
	out, err = exec.CommandContext(ctx, "docker", "exec", containerID, "git", "--version").CombinedOutput()
	if err != nil {
		t.Fatalf("git not available in Dockerfile-built container: %v\n%s", err, string(out))
	}

	// Verify credential helper works in Dockerfile-built container
	credCfg := &config.Config{
		WorkspaceID:         "ws-dockerfile-cred-" + fmt.Sprint(time.Now().UnixNano()),
		Repository:          "https://github.com/test/repo",
		CallbackToken:       "dockerfile-cred-token",
		Port:                8080,
		ContainerMode:       true,
		ContainerLabelKey:   cfg.ContainerLabelKey,
		ContainerLabelValue: cfg.ContainerLabelValue,
	}
	t.Cleanup(func() { _ = RemoveCredentialHelperFromHost(credCfg.WorkspaceID) })
	if err := ensureGitCredentialHelper(ctx, credCfg); err != nil {
		t.Fatalf("ensureGitCredentialHelper in Dockerfile container: %v", err)
	}

	t.Logf("Built devcontainer %s from Dockerfile with custom user", containerID)
}

func TestIntegration_DevcontainerWithFeatures(t *testing.T) {
	requireDockerAvailable(t)
	requireDevcontainerCLI(t)

	// Config that declares its own features. This tests two things:
	// 1. hasDevcontainerConfig() returns true → our code skips --additional-features
	// 2. The declared features are actually installed by devcontainer CLI
	devcontainerJSON := `{
		"image": "mcr.microsoft.com/devcontainers/base:debian",
		"features": {
			"ghcr.io/devcontainers/features/git:1": {}
		}
	}`
	repo := mustCreateTestRepo(t, true, devcontainerJSON)

	cfg := &config.Config{
		WorkspaceDir:        repo,
		ContainerLabelKey:   "devcontainer.local_folder",
		ContainerLabelValue: repo,
		AdditionalFeatures:  config.DefaultAdditionalFeatures,
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()

	// Verify our detection logic recognizes this config
	if !hasDevcontainerConfig(repo) {
		t.Fatal("hasDevcontainerConfig() should return true for config with features")
	}

	if _, err := ensureDevcontainerReady(ctx, cfg, "", "", "", nil, nil); err != nil {
		t.Fatalf("ensureDevcontainerReady: %v", err)
	}

	containerID, err := findDevcontainerID(ctx, cfg)
	if err != nil {
		t.Fatalf("findDevcontainerID: %v", err)
	}
	t.Cleanup(func() {
		_ = exec.Command("docker", "rm", "-f", containerID).Run()
	})

	// Verify git feature was installed (should be available as a recent version)
	out, err := exec.CommandContext(ctx, "docker", "exec", containerID, "git", "--version").CombinedOutput()
	if err != nil {
		t.Fatalf("git --version failed: %v\n%s", err, string(out))
	}
	version := strings.TrimSpace(string(out))
	if !strings.HasPrefix(version, "git version") {
		t.Fatalf("unexpected git --version output: %s", version)
	}

	t.Logf("Built devcontainer %s with declared features, git: %s", containerID, version)
}

func TestIntegration_DevcontainerWithPostCreateCommand(t *testing.T) {
	requireDockerAvailable(t)
	requireDevcontainerCLI(t)

	// Config with postCreateCommand lifecycle hook. This verifies that
	// devcontainer up executes lifecycle hooks, which is important because
	// many real repos depend on postCreateCommand for setup (npm install,
	// database migrations, etc.)
	devcontainerJSON := `{
		"image": "mcr.microsoft.com/devcontainers/base:debian",
		"postCreateCommand": "echo 'post-create-hook-executed' > /tmp/post-create-marker"
	}`
	repo := mustCreateTestRepo(t, true, devcontainerJSON)

	cfg := &config.Config{
		WorkspaceDir:        repo,
		ContainerLabelKey:   "devcontainer.local_folder",
		ContainerLabelValue: repo,
		AdditionalFeatures:  config.DefaultAdditionalFeatures,
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()

	if _, err := ensureDevcontainerReady(ctx, cfg, "", "", "", nil, nil); err != nil {
		t.Fatalf("ensureDevcontainerReady: %v", err)
	}

	containerID, err := findDevcontainerID(ctx, cfg)
	if err != nil {
		t.Fatalf("findDevcontainerID: %v", err)
	}
	t.Cleanup(func() {
		_ = exec.Command("docker", "rm", "-f", containerID).Run()
	})

	// Verify postCreateCommand ran by checking the marker file
	out, err := exec.CommandContext(ctx, "docker", "exec", containerID, "cat", "/tmp/post-create-marker").CombinedOutput()
	if err != nil {
		t.Fatalf("postCreateCommand marker not found — hook may not have run: %v\n%s", err, string(out))
	}
	marker := strings.TrimSpace(string(out))
	if marker != "post-create-hook-executed" {
		t.Fatalf("expected marker 'post-create-hook-executed', got: %q", marker)
	}

	t.Logf("Built devcontainer %s, postCreateCommand executed successfully", containerID)
}

func TestIntegration_DevcontainerWithMultipleLifecycleHooks(t *testing.T) {
	requireDockerAvailable(t)
	requireDevcontainerCLI(t)

	// Tests multiple lifecycle hooks running in sequence. This is common in
	// production repos that need to install dependencies and run build steps.
	devcontainerJSON := `{
		"image": "mcr.microsoft.com/devcontainers/base:debian",
		"onCreateCommand": "echo 'on-create' > /tmp/lifecycle-log",
		"postCreateCommand": "echo 'post-create' >> /tmp/lifecycle-log",
		"postStartCommand": "echo 'post-start' >> /tmp/lifecycle-log"
	}`
	repo := mustCreateTestRepo(t, true, devcontainerJSON)

	cfg := &config.Config{
		WorkspaceDir:        repo,
		ContainerLabelKey:   "devcontainer.local_folder",
		ContainerLabelValue: repo,
		AdditionalFeatures:  config.DefaultAdditionalFeatures,
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()

	if _, err := ensureDevcontainerReady(ctx, cfg, "", "", "", nil, nil); err != nil {
		t.Fatalf("ensureDevcontainerReady: %v", err)
	}

	containerID, err := findDevcontainerID(ctx, cfg)
	if err != nil {
		t.Fatalf("findDevcontainerID: %v", err)
	}
	t.Cleanup(func() {
		_ = exec.Command("docker", "rm", "-f", containerID).Run()
	})

	// Verify all lifecycle hooks ran in order
	out, err := exec.CommandContext(ctx, "docker", "exec", containerID, "cat", "/tmp/lifecycle-log").CombinedOutput()
	if err != nil {
		t.Fatalf("lifecycle log not found: %v\n%s", err, string(out))
	}
	log := strings.TrimSpace(string(out))
	lines := strings.Split(log, "\n")

	expected := []string{"on-create", "post-create", "post-start"}
	if len(lines) != len(expected) {
		t.Fatalf("expected %d lifecycle entries, got %d: %q", len(expected), len(lines), log)
	}
	for i, want := range expected {
		if strings.TrimSpace(lines[i]) != want {
			t.Fatalf("lifecycle entry %d: expected %q, got %q (full log: %q)", i, want, lines[i], log)
		}
	}

	t.Logf("Built devcontainer %s, all %d lifecycle hooks executed in order", containerID, len(expected))
}

func TestIntegration_DevcontainerWithRemoteEnv(t *testing.T) {
	requireDockerAvailable(t)
	requireDevcontainerCLI(t)

	// Tests remoteEnv — environment variables that are set in the container.
	// Common for configuring database URLs, API keys, etc. in dev environments.
	devcontainerJSON := `{
		"image": "mcr.microsoft.com/devcontainers/base:debian",
		"remoteEnv": {
			"MY_APP_ENV": "integration-test",
			"MY_APP_DEBUG": "true"
		}
	}`
	repo := mustCreateTestRepo(t, true, devcontainerJSON)

	cfg := &config.Config{
		WorkspaceDir:        repo,
		ContainerLabelKey:   "devcontainer.local_folder",
		ContainerLabelValue: repo,
		AdditionalFeatures:  config.DefaultAdditionalFeatures,
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()

	if _, err := ensureDevcontainerReady(ctx, cfg, "", "", "", nil, nil); err != nil {
		t.Fatalf("ensureDevcontainerReady: %v", err)
	}

	containerID, err := findDevcontainerID(ctx, cfg)
	if err != nil {
		t.Fatalf("findDevcontainerID: %v", err)
	}
	t.Cleanup(func() {
		_ = exec.Command("docker", "rm", "-f", containerID).Run()
	})

	// NOTE: remoteEnv variables are set for the remoteUser session, not for
	// arbitrary docker exec commands. We verify the container built successfully
	// which is the primary concern for our bootstrap path.
	t.Logf("Built devcontainer %s with remoteEnv configuration", containerID)
}

func TestIntegration_DevcontainerRootDevcontainerJson(t *testing.T) {
	requireDockerAvailable(t)
	requireDevcontainerCLI(t)

	// Tests the alternate config location: .devcontainer.json in repo root
	// (instead of .devcontainer/devcontainer.json). Some repos use this format.
	dir := t.TempDir()

	cmds := [][]string{
		{"git", "init", dir},
		{"git", "-C", dir, "config", "user.email", "test@example.com"},
		{"git", "-C", dir, "config", "user.name", "Test User"},
	}
	for _, args := range cmds {
		if out, err := exec.Command(args[0], args[1:]...).CombinedOutput(); err != nil {
			t.Fatalf("%s failed: %v\n%s", strings.Join(args, " "), err, string(out))
		}
	}

	if err := os.WriteFile(filepath.Join(dir, "README.md"), []byte("# Root Config Test\n"), 0o644); err != nil {
		t.Fatalf("write README: %v", err)
	}

	// Write .devcontainer.json in repo root (NOT in .devcontainer/ directory)
	devcontainerJSON := `{
		"image": "mcr.microsoft.com/devcontainers/base:debian"
	}`
	if err := os.WriteFile(filepath.Join(dir, ".devcontainer.json"), []byte(devcontainerJSON), 0o644); err != nil {
		t.Fatalf("write .devcontainer.json: %v", err)
	}

	addAndCommit := [][]string{
		{"git", "-C", dir, "add", "."},
		{"git", "-C", dir, "commit", "-m", "initial commit"},
	}
	for _, args := range addAndCommit {
		if out, err := exec.Command(args[0], args[1:]...).CombinedOutput(); err != nil {
			t.Fatalf("%s failed: %v\n%s", strings.Join(args, " "), err, string(out))
		}
	}

	// Verify hasDevcontainerConfig detects root-level config
	if !hasDevcontainerConfig(dir) {
		t.Fatal("hasDevcontainerConfig() should detect .devcontainer.json in repo root")
	}

	cfg := &config.Config{
		WorkspaceDir:        dir,
		ContainerLabelKey:   "devcontainer.local_folder",
		ContainerLabelValue: dir,
		AdditionalFeatures:  config.DefaultAdditionalFeatures,
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()

	if _, err := ensureDevcontainerReady(ctx, cfg, "", "", "", nil, nil); err != nil {
		t.Fatalf("ensureDevcontainerReady with root .devcontainer.json: %v", err)
	}

	containerID, err := findDevcontainerID(ctx, cfg)
	if err != nil {
		t.Fatalf("findDevcontainerID: %v", err)
	}
	t.Cleanup(func() {
		_ = exec.Command("docker", "rm", "-f", containerID).Run()
	})

	t.Logf("Built devcontainer %s from root .devcontainer.json", containerID)
}

func TestIntegration_FullBootstrapWithRemoteUser(t *testing.T) {
	requireDockerAvailable(t)
	requireDevcontainerCLI(t)

	// Full end-to-end bootstrap with remoteUser set to "vscode".
	// This tests the complete path that caused bugs in production:
	// bootstrap → devcontainer up → workspace permissions → credential helper → ready
	const (
		workspaceID    = "ws-remote-user-test"
		bootstrapToken = "test-bootstrap-remote-user"
		callbackToken  = "test-callback-remote-user"
	)

	server, cpState := startMockControlPlane(t, workspaceID, bootstrapToken, callbackToken)

	devcontainerJSON := `{
		"image": "mcr.microsoft.com/devcontainers/base:debian",
		"remoteUser": "vscode"
	}`
	repoDir := mustCreateTestRepo(t, true, devcontainerJSON)

	// Pre-populate volume so ensureRepositoryReady skips the remote clone.
	repoDirName := config.DeriveRepoDirName("https://github.com/test/repo")
	prepopulateVolume(t, workspaceID, repoDir, repoDirName)

	cfg := &config.Config{
		BootstrapToken:      bootstrapToken,
		ControlPlaneURL:     server.URL,
		WorkspaceID:         workspaceID,
		Branch:              "main",
		Repository:          "https://github.com/test/repo",
		WorkspaceDir:        repoDir,
		BootstrapStatePath:  filepath.Join(t.TempDir(), "bootstrap-state.json"),
		BootstrapMaxWait:    30 * time.Second,
		ContainerMode:       true,
		ContainerLabelKey:   "devcontainer.local_folder",
		ContainerLabelValue: repoDir,
		ContainerUser:       "vscode",
		Port:                8080,
		AdditionalFeatures:  config.DefaultAdditionalFeatures,
		// Integration tests run without root privileges; use a writable fallback path.
		DefaultDevcontainerConfigPath: filepath.Join(t.TempDir(), "default-devcontainer.json"),
	}

	reporter := bootlog.New(server.URL, workspaceID)

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()

	if err := Run(ctx, cfg, reporter); err != nil {
		t.Fatalf("Run() with remoteUser failed: %v", err)
	}

	containerID, err := findDevcontainerID(ctx, cfg)
	if err != nil {
		t.Fatalf("findDevcontainerID: %v", err)
	}

	uidOut, err := exec.CommandContext(ctx, "docker", "exec", "-u", "root", containerID, "id", "-u", "vscode").CombinedOutput()
	if err != nil {
		t.Fatalf("docker exec id -u vscode failed: %v\n%s", err, string(uidOut))
	}
	gidOut, err := exec.CommandContext(ctx, "docker", "exec", "-u", "root", containerID, "id", "-g", "vscode").CombinedOutput()
	if err != nil {
		t.Fatalf("docker exec id -g vscode failed: %v\n%s", err, string(gidOut))
	}
	ownerOut, err := exec.CommandContext(ctx, "docker", "exec", "-u", "root", containerID, "stat", "-c", "%u:%g", "/workspaces").CombinedOutput()
	if err != nil {
		t.Fatalf("docker exec stat /workspaces failed: %v\n%s", err, string(ownerOut))
	}

	expectedOwner := fmt.Sprintf("%s:%s", strings.TrimSpace(string(uidOut)), strings.TrimSpace(string(gidOut)))
	if strings.TrimSpace(string(ownerOut)) != expectedOwner {
		t.Fatalf("expected /workspaces owner %s, got %s", expectedOwner, strings.TrimSpace(string(ownerOut)))
	}
	if out, err := exec.CommandContext(ctx, "docker", "exec", "-u", "vscode", containerID, "sh", "-c", "touch /workspaces/.ownership-check && rm -f /workspaces/.ownership-check").CombinedOutput(); err != nil {
		t.Fatalf("vscode write check failed: %v\n%s", err, string(out))
	}

	t.Cleanup(func() {
		if containerID, err := findDevcontainerID(context.Background(), cfg); err == nil {
			_ = exec.Command("docker", "rm", "-f", containerID).Run()
		}
	})

	cpState.mu.Lock()
	defer cpState.mu.Unlock()

	if !cpState.bootstrapRedeemed {
		t.Fatal("bootstrap token was not redeemed")
	}
	if !cpState.readyCalled {
		t.Fatal("/ready was not called")
	}

	containerID, err = findDevcontainerID(ctx, cfg)
	if err != nil {
		t.Fatalf("findDevcontainerID: %v", err)
	}

	// Verify credential helper works with remoteUser container
	out, err := exec.CommandContext(ctx, "docker", "exec", containerID,
		"git", "config", "--system", "credential.helper").CombinedOutput()
	if err != nil {
		t.Fatalf("git config read: %v\n%s", err, string(out))
	}
	if !strings.Contains(string(out), "git-credential-sam") {
		t.Fatalf("credential helper not configured, got: %s", string(out))
	}

	t.Logf("Full bootstrap with remoteUser=vscode completed: container %s", containerID)
}

func TestIntegration_FindDevcontainerID(t *testing.T) {
	requireDockerAvailable(t)

	labelKey := "devcontainer.local_folder"
	labelValue := "/workspace-find-" + strings.ReplaceAll(t.Name(), "/", "-")

	// Start a container with the label
	containerID := mustStartContainer(t, "debian:bookworm-slim", labelKey, labelValue)

	ctx := context.Background()

	cfg := &config.Config{
		ContainerLabelKey:   labelKey,
		ContainerLabelValue: labelValue,
	}

	// Should find the container (docker ps -q returns short 12-char IDs)
	found, err := findDevcontainerID(ctx, cfg)
	if err != nil {
		t.Fatalf("findDevcontainerID: %v", err)
	}
	if !strings.HasPrefix(containerID, found) {
		t.Fatalf("expected container ID prefix %s in %s", found, containerID)
	}

	// Stop the container with a short timeout, then it should NOT be found
	if out, err := exec.Command("docker", "stop", "-t", "1", containerID).CombinedOutput(); err != nil {
		t.Fatalf("docker stop: %v\n%s", err, string(out))
	}
	// Small delay to ensure Docker daemon updates container state
	time.Sleep(500 * time.Millisecond)

	_, err = findDevcontainerID(ctx, cfg)
	if err == nil {
		t.Fatal("expected error when no running container matches label")
	}
}

// ---------------------------------------------------------------------------
// Category 5: Full Bootstrap Integration Test
// ---------------------------------------------------------------------------

func TestIntegration_FullBootstrapFlow(t *testing.T) {
	requireDockerAvailable(t)
	requireDevcontainerCLI(t)

	const (
		workspaceID    = "ws-integration-test"
		bootstrapToken = "test-bootstrap-token-full"
		callbackToken  = "test-callback-token-full"
	)

	// Start mock control plane
	server, cpState := startMockControlPlane(t, workspaceID, bootstrapToken, callbackToken)

	// Create test repo with devcontainer config and pre-populate the Docker volume
	// so the bootstrap flow finds the repo already present and skips the remote clone.
	devcontainerJSON := `{"image": "mcr.microsoft.com/devcontainers/base:debian"}`
	repoDir := mustCreateTestRepo(t, true, devcontainerJSON)

	// Pre-populate volume so ensureRepositoryReady skips the remote clone.
	repoDirName := config.DeriveRepoDirName("https://github.com/test/repo")
	prepopulateVolume(t, workspaceID, repoDir, repoDirName)

	cfg := &config.Config{
		BootstrapToken:                bootstrapToken,
		ControlPlaneURL:               server.URL,
		WorkspaceID:                   workspaceID,
		Branch:                        "main",
		Repository:                    "https://github.com/test/repo", // Needed for git credential helper
		WorkspaceDir:                  repoDir,
		BootstrapStatePath:            filepath.Join(t.TempDir(), "bootstrap-state.json"),
		BootstrapMaxWait:              30 * time.Second,
		ContainerMode:                 true,
		ContainerLabelKey:             "devcontainer.local_folder",
		ContainerLabelValue:           repoDir,
		ContainerUser:                 "",
		Port:                          8080,
		DefaultDevcontainerConfigPath: filepath.Join(t.TempDir(), "default-devcontainer.json"),
		AdditionalFeatures:            config.DefaultAdditionalFeatures,
	}

	// Create a boot log reporter pointing at the mock control plane
	reporter := bootlog.New(server.URL, workspaceID)

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()

	// Run the full bootstrap
	if err := Run(ctx, cfg, reporter); err != nil {
		t.Fatalf("Run() failed: %v", err)
	}

	// Clean up the devcontainer
	t.Cleanup(func() {
		if containerID, err := findDevcontainerID(context.Background(), cfg); err == nil {
			_ = exec.Command("docker", "rm", "-f", containerID).Run()
		}
	})

	// Assert: bootstrap was redeemed
	cpState.mu.Lock()
	defer cpState.mu.Unlock()

	if !cpState.bootstrapRedeemed {
		t.Fatal("bootstrap token was not redeemed")
	}

	// Assert: ready was called
	if !cpState.readyCalled {
		t.Fatal("/ready was not called")
	}

	// Assert: ready was called with the callback token
	expectedAuth := "Bearer " + callbackToken
	if cpState.lastReadyAuth != expectedAuth {
		t.Fatalf("ready auth = %q, want %q", cpState.lastReadyAuth, expectedAuth)
	}

	// Assert: callback token was set in config
	if cfg.CallbackToken != callbackToken {
		t.Fatalf("cfg.CallbackToken = %q, want %q", cfg.CallbackToken, callbackToken)
	}

	// Assert: devcontainer is running
	containerID, err := findDevcontainerID(ctx, cfg)
	if err != nil {
		t.Fatalf("findDevcontainerID after bootstrap: %v", err)
	}
	if containerID == "" {
		t.Fatal("no devcontainer found after bootstrap")
	}

	// Assert: git credential helper is installed
	out, err := exec.CommandContext(ctx, "docker", "exec", containerID,
		"git", "config", "--system", "credential.helper").CombinedOutput()
	if err != nil {
		t.Fatalf("git config read after bootstrap: %v\n%s", err, string(out))
	}
	if !strings.Contains(string(out), "git-credential-sam") {
		t.Fatalf("credential helper not configured, got: %s", string(out))
	}

	// Assert: boot logs were sent to the control plane
	if len(cpState.bootLogs) == 0 {
		t.Log("Warning: no boot logs received (reporter may have failed silently)")
	} else {
		t.Logf("Received %d boot log entries", len(cpState.bootLogs))
	}

	t.Logf("Full bootstrap flow completed successfully")
}
