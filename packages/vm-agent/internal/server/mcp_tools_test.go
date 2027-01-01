package server

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/auth"
	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/ports"
)

// ---------- Test helpers ----------

// newMcpTestSessionManager creates a SessionManager suitable for unit tests.
func newMcpTestSessionManager() *auth.SessionManager {
	return auth.NewSessionManagerWithConfig(auth.SessionManagerConfig{
		CookieName:      "vm_session",
		Secure:          false,
		TTL:             1 * time.Hour,
		CleanupInterval: 1 * time.Hour,
		MaxSessions:     100,
	})
}

// mcpTestServer builds the minimal Server required for MCP tool handler tests.
func mcpTestServer(t *testing.T, controlPlaneURL string) *Server {
	t.Helper()
	sm := newMcpTestSessionManager()
	t.Cleanup(func() { sm.Stop() })

	return &Server{
		config: &config.Config{
			NodeID:                 "node-test-001",
			ControlPlaneURL:        controlPlaneURL,
			MCPShortCommandTimeout: config.DefaultMCPShortCommandTimeout,
			MCPDiffCommandTimeout:  config.DefaultMCPDiffCommandTimeout,
			MCPBuildPrepareTimeout: config.DefaultMCPBuildPrepareTimeout,
		},
		sessionManager:  sm,
		workspaces:      make(map[string]*WorkspaceRuntime),
		portScanners:    make(map[string]*ports.Scanner),
		workspaceEvents: map[string][]EventRecord{},
		nodeEvents:      make([]EventRecord, 0),
	}
}

// injectSession creates an auth.Session pre-loaded with workspace claims and
// returns a cookie that can be attached to requests so they pass
// requireWorkspaceRequestAuth without needing a real JWT.
//
// Because workspaceCookieName is unexported on SessionManager, we manually
// compute the expected cookie name using the same formula:
//
//	"vm_session_" + workspaceID
func injectSession(t *testing.T, sm *auth.SessionManager, workspaceID string) *http.Cookie {
	t.Helper()

	claims := &auth.Claims{}
	claims.Subject = "user-test-001"
	claims.Workspace = workspaceID

	session, err := sm.CreateSession(claims)
	if err != nil {
		t.Fatalf("injectSession: CreateSession: %v", err)
	}

	// The workspace-scoped cookie name mirrors workspaceCookieName() in session.go.
	cookieName := "vm_session_" + workspaceID
	return &http.Cookie{Name: cookieName, Value: session.ID}
}

// mcpGET fires a GET request at a handler with optional auth cookie.
func mcpGET(
	t *testing.T,
	s *Server,
	path string,
	workspaceID string,
	withAuth bool,
	handlerFn http.HandlerFunc,
) *httptest.ResponseRecorder {
	t.Helper()

	req := httptest.NewRequest(http.MethodGet, path, nil)
	req.SetPathValue("workspaceId", workspaceID)

	if withAuth {
		cookie := injectSession(t, s.sessionManager, workspaceID)
		req.AddCookie(cookie)
	}

	rec := httptest.NewRecorder()
	handlerFn(rec, req)
	return rec
}

// mcpPOST fires a POST request at a handler with a JSON body and optional auth cookie.
func mcpPOST(
	t *testing.T,
	s *Server,
	path string,
	workspaceID string,
	withAuth bool,
	body interface{},
	handlerFn http.HandlerFunc,
) *httptest.ResponseRecorder {
	t.Helper()

	bodyBytes, err := json.Marshal(body)
	if err != nil {
		t.Fatalf("mcpPOST: marshal body: %v", err)
	}

	req := httptest.NewRequest(http.MethodPost, path, bytes.NewReader(bodyBytes))
	req.Header.Set("Content-Type", "application/json")
	req.SetPathValue("workspaceId", workspaceID)

	if withAuth {
		cookie := injectSession(t, s.sessionManager, workspaceID)
		req.AddCookie(cookie)
	}

	rec := httptest.NewRecorder()
	handlerFn(rec, req)
	return rec
}

// decodeJSON is a convenience wrapper that unmarshals a response body into v.
func decodeJSON(t *testing.T, rec *httptest.ResponseRecorder, v interface{}) {
	t.Helper()
	if err := json.NewDecoder(rec.Body).Decode(v); err != nil {
		t.Fatalf("decodeJSON: %v (body: %s)", err, rec.Body.String())
	}
}

// ---------- GET /workspaces/{workspaceId}/mcp/workspace-info ----------

func TestMcpWorkspaceInfo_AuthRejection(t *testing.T) {
	t.Parallel()
	s := mcpTestServer(t, "https://api.example.com")

	rec := mcpGET(t, s, "/workspaces/ws-001/mcp/workspace-info", "ws-001", false, s.handleMcpWorkspaceInfo)

	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401, got %d (body: %s)", rec.Code, rec.Body.String())
	}
}

func TestMcpWorkspaceInfo_WorkspaceNotFound(t *testing.T) {
	t.Parallel()
	s := mcpTestServer(t, "https://api.example.com")

	// No workspace registered — resolveContainerForWorkspace returns "workspace not found".
	rec := mcpGET(t, s, "/workspaces/ws-missing/mcp/workspace-info", "ws-missing", true, s.handleMcpWorkspaceInfo)

	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("expected 500 for missing workspace, got %d (body: %s)", rec.Code, rec.Body.String())
	}

	var errResp map[string]string
	decodeJSON(t, rec, &errResp)
	if !strings.Contains(errResp["error"], "workspace not found") {
		t.Errorf("expected error to mention 'workspace not found', got %q", errResp["error"])
	}
}

func TestMcpWorkspaceInfo_WorkspaceNotRunning(t *testing.T) {
	t.Parallel()
	s := mcpTestServer(t, "https://api.example.com")

	// Workspace exists but is in "stopped" status.
	s.workspaces["ws-stopped"] = &WorkspaceRuntime{
		ID:         "ws-stopped",
		Status:     "stopped",
		Repository: "octo/repo",
		Branch:     "main",
		CreatedAt:  time.Now().Add(-10 * time.Minute),
	}

	rec := mcpGET(t, s, "/workspaces/ws-stopped/mcp/workspace-info", "ws-stopped", true, s.handleMcpWorkspaceInfo)

	// resolveContainerForWorkspace rejects non-running/recovery statuses.
	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("expected 500 for non-running workspace, got %d (body: %s)", rec.Code, rec.Body.String())
	}
}

func TestMcpWorkspaceInfo_ContainerModeDisabled(t *testing.T) {
	t.Parallel()
	s := mcpTestServer(t, "https://api.example.com")
	s.config.ContainerMode = false

	s.workspaces["ws-001"] = &WorkspaceRuntime{
		ID:         "ws-001",
		Status:     "running",
		Repository: "octo/fallback-repo",
		Branch:     "feature-branch",
		CreatedAt:  time.Now().Add(-5 * time.Minute),
	}

	// Container mode is off — resolveContainerForWorkspace returns "container mode is not enabled".
	rec := mcpGET(t, s, "/workspaces/ws-001/mcp/workspace-info", "ws-001", true, s.handleMcpWorkspaceInfo)

	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("expected 500 when container mode disabled, got %d (body: %s)", rec.Code, rec.Body.String())
	}
}

func TestMcpWorkspaceInfo_StandaloneUsesLocalWorkspace(t *testing.T) {
	t.Parallel()
	s := mcpTestServer(t, "https://api.example.com")
	workDir := t.TempDir()
	s.config.Role = config.RoleStandalone
	s.config.WorkspaceDir = workDir
	s.config.ContainerWorkDir = workDir

	s.workspaces["ws-standalone"] = &WorkspaceRuntime{
		ID:               "ws-standalone",
		Status:           "running",
		Repository:       "octo/repo",
		Branch:           "main",
		WorkspaceDir:     workDir,
		ContainerWorkDir: workDir,
		CreatedAt:        time.Now().Add(-5 * time.Minute),
	}

	rec := mcpGET(t, s, "/workspaces/ws-standalone/mcp/workspace-info", "ws-standalone", true, s.handleMcpWorkspaceInfo)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 for standalone workspace info, got %d (body: %s)", rec.Code, rec.Body.String())
	}

	var resp McpWorkspaceInfoResponse
	decodeJSON(t, rec, &resp)
	if resp.WorkDir != workDir {
		t.Fatalf("workDir = %q, want %q", resp.WorkDir, workDir)
	}
	if resp.Branch != "main" {
		t.Fatalf("branch = %q, want main", resp.Branch)
	}
}

// ---------- GET /workspaces/{workspaceId}/mcp/credential-status ----------

func TestMcpCredentialStatus_AuthRejection(t *testing.T) {
	t.Parallel()
	s := mcpTestServer(t, "https://api.example.com")

	rec := mcpGET(t, s, "/workspaces/ws-001/mcp/credential-status", "ws-001", false, s.handleMcpCredentialStatus)

	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401, got %d", rec.Code)
	}
}

func TestMcpCredentialStatus_WorkspaceNotFound(t *testing.T) {
	t.Parallel()
	s := mcpTestServer(t, "https://api.example.com")

	rec := mcpGET(t, s, "/workspaces/ws-missing/mcp/credential-status", "ws-missing", true, s.handleMcpCredentialStatus)

	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("expected 500 for missing workspace, got %d", rec.Code)
	}

	var errResp map[string]string
	decodeJSON(t, rec, &errResp)
	if !strings.Contains(errResp["error"], "workspace not found") {
		t.Errorf("expected 'workspace not found' in error, got %q", errResp["error"])
	}
}

func TestMcpCredentialStatus_WorkspaceNotRunning(t *testing.T) {
	t.Parallel()
	s := mcpTestServer(t, "https://api.example.com")

	s.workspaces["ws-creating"] = &WorkspaceRuntime{
		ID:     "ws-creating",
		Status: "creating",
	}

	rec := mcpGET(t, s, "/workspaces/ws-creating/mcp/credential-status", "ws-creating", true, s.handleMcpCredentialStatus)

	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("expected 500 for non-running workspace, got %d", rec.Code)
	}
}

func TestMcpCredentialStatus_ContainerModeDisabled(t *testing.T) {
	t.Parallel()
	s := mcpTestServer(t, "https://api.example.com")
	s.config.ContainerMode = false

	s.workspaces["ws-001"] = &WorkspaceRuntime{
		ID:     "ws-001",
		Status: "running",
	}

	// Without container mode, resolveContainerForWorkspace returns an error.
	rec := mcpGET(t, s, "/workspaces/ws-001/mcp/credential-status", "ws-001", true, s.handleMcpCredentialStatus)

	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("expected 500 when container mode disabled, got %d", rec.Code)
	}
}

// ---------- GET /workspaces/{workspaceId}/mcp/network-info ----------

func TestMcpNetworkInfo_AuthRejection(t *testing.T) {
	t.Parallel()
	s := mcpTestServer(t, "https://api.example.com")

	rec := mcpGET(t, s, "/workspaces/ws-001/mcp/network-info", "ws-001", false, s.handleMcpNetworkInfo)

	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401, got %d", rec.Code)
	}
}

func TestMcpNetworkInfo_HappyPath_NoPorts(t *testing.T) {
	t.Parallel()
	s := mcpTestServer(t, "https://api.example.com")

	// No port scanner registered for workspace — ports list should be empty.
	rec := mcpGET(t, s, "/workspaces/ws-001/mcp/network-info", "ws-001", true, s.handleMcpNetworkInfo)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d (body: %s)", rec.Code, rec.Body.String())
	}

	var resp McpNetworkInfoResponse
	decodeJSON(t, rec, &resp)

	if resp.WorkspaceURL != "https://ws-ws-001.example.com" {
		t.Errorf("unexpected WorkspaceURL: %q", resp.WorkspaceURL)
	}
	if resp.BaseDomain != "example.com" {
		t.Errorf("unexpected BaseDomain: %q", resp.BaseDomain)
	}
	if resp.Ports == nil {
		t.Error("expected non-nil Ports slice")
	}
	if len(resp.Ports) != 0 {
		t.Errorf("expected 0 ports, got %d", len(resp.Ports))
	}
}

// TestMcpNetworkInfo_HappyPath_WithScanner verifies that a registered scanner is
// consulted for port data, and that the response lists detected ports with the
// correct external URL pattern. The scanner is registered but has no open ports
// (it has not scanned yet), so the result is an empty list — this tests the code
// path that reads from the scanner rather than returning nil.
func TestMcpNetworkInfo_HappyPath_WithEmptyScanner(t *testing.T) {
	t.Parallel()
	s := mcpTestServer(t, "https://api.example.com")

	scanner := ports.NewScanner(ports.ScannerConfig{
		Enabled:  true,
		Interval: 24 * time.Hour, // won't tick during test
	})

	s.portScannerMu.Lock()
	s.portScanners["ws-001"] = scanner
	s.portScannerMu.Unlock()

	rec := mcpGET(t, s, "/workspaces/ws-001/mcp/network-info", "ws-001", true, s.handleMcpNetworkInfo)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d (body: %s)", rec.Code, rec.Body.String())
	}

	var resp McpNetworkInfoResponse
	decodeJSON(t, rec, &resp)

	// Scanner registered but no ports detected yet — slice must be non-nil and empty.
	if resp.Ports == nil {
		t.Error("expected non-nil Ports slice even when scanner reports no open ports")
	}
	if len(resp.Ports) != 0 {
		t.Errorf("expected 0 ports from empty scanner, got %d", len(resp.Ports))
	}
}

// TestMcpNetworkInfo_WorkspaceURLConstruction verifies URL construction across domains.
func TestMcpNetworkInfo_WorkspaceURLConstruction(t *testing.T) {
	t.Parallel()

	tests := []struct {
		controlPlaneURL      string
		workspaceID          string
		expectedWorkspaceURL string
		expectedBaseDomain   string
	}{
		{
			controlPlaneURL:      "https://api.example.com",
			workspaceID:          "ws-abc",
			expectedWorkspaceURL: "https://ws-ws-abc.example.com",
			expectedBaseDomain:   "example.com",
		},
		{
			controlPlaneURL:      "https://api.sammy.party",
			workspaceID:          "ws-xyz",
			expectedWorkspaceURL: "https://ws-ws-xyz.sammy.party",
			expectedBaseDomain:   "sammy.party",
		},
	}

	for _, tc := range tests {
		tc := tc
		t.Run(tc.controlPlaneURL, func(t *testing.T) {
			t.Parallel()
			s := mcpTestServer(t, tc.controlPlaneURL)

			rec := mcpGET(t, s, "/workspaces/"+tc.workspaceID+"/mcp/network-info", tc.workspaceID, true, s.handleMcpNetworkInfo)

			if rec.Code != http.StatusOK {
				t.Fatalf("expected 200, got %d", rec.Code)
			}

			var resp McpNetworkInfoResponse
			decodeJSON(t, rec, &resp)

			if resp.WorkspaceURL != tc.expectedWorkspaceURL {
				t.Errorf("WorkspaceURL = %q, want %q", resp.WorkspaceURL, tc.expectedWorkspaceURL)
			}
			if resp.BaseDomain != tc.expectedBaseDomain {
				t.Errorf("BaseDomain = %q, want %q", resp.BaseDomain, tc.expectedBaseDomain)
			}
		})
	}
}

// TestMcpNetworkInfo_WorkspaceRouteMismatch verifies that a mismatch between the
// X-SAM-Workspace-Id header and the path workspaceId returns 403.
func TestMcpNetworkInfo_WorkspaceRouteMismatch(t *testing.T) {
	t.Parallel()
	s := mcpTestServer(t, "https://api.example.com")

	cookie := injectSession(t, s.sessionManager, "ws-001")

	req := httptest.NewRequest(http.MethodGet, "/workspaces/ws-001/mcp/network-info", nil)
	req.SetPathValue("workspaceId", "ws-001")
	req.Header.Set("X-SAM-Workspace-Id", "ws-OTHER") // deliberate mismatch
	req.AddCookie(cookie)

	rec := httptest.NewRecorder()
	s.handleMcpNetworkInfo(rec, req)

	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for workspace route mismatch, got %d (body: %s)", rec.Code, rec.Body.String())
	}
}

// ---------- POST /workspaces/{workspaceId}/mcp/expose-port ----------

func TestMcpExposePort_AuthRejection(t *testing.T) {
	t.Parallel()
	s := mcpTestServer(t, "https://api.example.com")

	rec := mcpPOST(t, s, "/workspaces/ws-001/mcp/expose-port", "ws-001", false,
		McpExposePortRequest{Port: 3000}, s.handleMcpExposePort)

	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401, got %d", rec.Code)
	}
}

func TestMcpExposePort_InvalidPort_Zero(t *testing.T) {
	t.Parallel()
	s := mcpTestServer(t, "https://api.example.com")

	rec := mcpPOST(t, s, "/workspaces/ws-001/mcp/expose-port", "ws-001", true,
		McpExposePortRequest{Port: 0}, s.handleMcpExposePort)

	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for port=0, got %d (body: %s)", rec.Code, rec.Body.String())
	}

	var errResp map[string]string
	decodeJSON(t, rec, &errResp)
	if !strings.Contains(errResp["error"], "port must be between") {
		t.Errorf("expected port range error, got %q", errResp["error"])
	}
}

func TestMcpExposePort_InvalidPort_TooHigh(t *testing.T) {
	t.Parallel()
	s := mcpTestServer(t, "https://api.example.com")

	rec := mcpPOST(t, s, "/workspaces/ws-001/mcp/expose-port", "ws-001", true,
		McpExposePortRequest{Port: 99999}, s.handleMcpExposePort)

	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for port=99999, got %d (body: %s)", rec.Code, rec.Body.String())
	}

	var errResp map[string]string
	decodeJSON(t, rec, &errResp)
	if !strings.Contains(errResp["error"], "port must be between") {
		t.Errorf("expected port range error, got %q", errResp["error"])
	}
}

func TestMcpExposePort_InvalidPort_Negative(t *testing.T) {
	t.Parallel()
	s := mcpTestServer(t, "https://api.example.com")

	rec := mcpPOST(t, s, "/workspaces/ws-001/mcp/expose-port", "ws-001", true,
		McpExposePortRequest{Port: -1}, s.handleMcpExposePort)

	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for port=-1, got %d", rec.Code)
	}
}

// A person's own machine has no port scanner, so the port itself has to answer.
func TestMcpExposePort_WithoutAScannerThePortIsTried(t *testing.T) {
	t.Parallel()
	port, listen := reserveClosedPort(t)

	ask := func(agentPort int) McpExposePortResponse {
		t.Helper()
		s := mcpTestServer(t, "https://api.example.com")
		s.config.Port = agentPort
		rec := mcpPOST(t, s, "/workspaces/ws-001/mcp/expose-port", "ws-001", true,
			McpExposePortRequest{Port: port, Label: "dev server"}, s.handleMcpExposePort)
		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200, got %d (body: %s)", rec.Code, rec.Body.String())
		}
		var resp McpExposePortResponse
		decodeJSON(t, rec, &resp)
		return resp
	}

	want := McpExposePortResponse{
		Port:        port,
		ExternalURL: fmt.Sprintf("https://ws-ws-001--%d.example.com", port),
		Listening:   false,
		Label:       "dev server",
	}
	if got := ask(0); got != want {
		t.Errorf("no server: got %+v, want %+v", got, want)
	}
	listen()
	if got := ask(port); got != want {
		t.Errorf("SAM's own port, whose link is refused: got %+v, want %+v", got, want)
	}
	want.Listening = true
	if got := ask(0); got != want {
		t.Errorf("a running server: got %+v, want %+v", got, want)
	}
}

// reserveClosedPort holds a port of 127.0.0.1 that refuses connections until listen is called. The port
// of a server that was closed is free, and a test running in parallel can be given it.
func reserveClosedPort(t *testing.T) (port int, listen func()) {
	t.Helper()
	fd, err := syscall.Socket(syscall.AF_INET, syscall.SOCK_STREAM, 0)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = syscall.Close(fd) })
	syscall.CloseOnExec(fd)
	if err := syscall.Bind(fd, &syscall.SockaddrInet4{Addr: [4]byte{127, 0, 0, 1}}); err != nil {
		t.Fatal(err)
	}
	address, err := syscall.Getsockname(fd)
	if err != nil {
		t.Fatal(err)
	}
	return address.(*syscall.SockaddrInet4).Port, func() {
		t.Helper()
		if err := syscall.Listen(fd, syscall.SOMAXCONN); err != nil {
			t.Fatal(err)
		}
	}
}

// On a machine with containers, the port has to answer in the workspace's own container.
func TestMcpExposePort_TriesTheWorkspacesContainer(t *testing.T) {
	docker := filepath.Join(t.TempDir(), "docker")
	script := `#!/bin/sh
case "$1" in
 ps) printf 'container\t2026-01-01 00:00:00 +0000 UTC\n' ;;
 inspect) case "$3" in *State.Running*) printf 'true\n';; *) printf '127.0.0.2\n';; esac ;;
esac
`
	if err := os.WriteFile(docker, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("SAM_DOCKER_CLI_PATH", docker)

	for host, want := range map[string]bool{"127.0.0.2": true, "127.0.0.1": false} {
		listener, err := net.Listen("tcp", host+":0")
		if err != nil {
			t.Skipf("this system has no address %s: %v", host, err)
		}
		t.Cleanup(func() { _ = listener.Close() })
		s := mcpTestServer(t, "https://api.example.com")
		s.config.ContainerMode = true
		s.workspaces["ws-001"] = &WorkspaceRuntime{ID: "ws-001", Status: "running", ContainerLabelValue: "/workspace/repo"}
		rec := mcpPOST(t, s, "/workspaces/ws-001/mcp/expose-port", "ws-001", true,
			McpExposePortRequest{Port: listener.Addr().(*net.TCPAddr).Port}, s.handleMcpExposePort)
		var resp McpExposePortResponse
		decodeJSON(t, rec, &resp)
		if rec.Code != http.StatusOK || resp.Listening != want {
			t.Errorf("a server on %s: status %d, listening %v, want %v", host, rec.Code, resp.Listening, want)
		}
	}
}

func TestMcpExposePort_HappyPath_ScannerEmptyNoPorts(t *testing.T) {
	t.Parallel()
	s := mcpTestServer(t, "https://api.example.com")

	// Register an empty scanner (no ports detected). Nothing answers on port 1 either.
	scanner := ports.NewScanner(ports.ScannerConfig{
		Enabled:  true,
		Interval: 24 * time.Hour,
	})

	s.portScannerMu.Lock()
	s.portScanners["ws-001"] = scanner
	s.portScannerMu.Unlock()

	rec := mcpPOST(t, s, "/workspaces/ws-001/mcp/expose-port", "ws-001", true,
		McpExposePortRequest{Port: 1}, s.handleMcpExposePort)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d (body: %s)", rec.Code, rec.Body.String())
	}

	var resp McpExposePortResponse
	decodeJSON(t, rec, &resp)

	if resp.Listening {
		t.Error("expected Listening=false when scanner has no open ports")
	}
	if resp.Port != 1 {
		t.Errorf("Port = %d, want 1", resp.Port)
	}
	if resp.ExternalURL != "https://ws-ws-001--1.example.com" {
		t.Errorf("ExternalURL = %q, want https://ws-ws-001--1.example.com", resp.ExternalURL)
	}
}

func TestMcpExposePort_InvalidBody(t *testing.T) {
	t.Parallel()
	s := mcpTestServer(t, "https://api.example.com")

	cookie := injectSession(t, s.sessionManager, "ws-001")

	req := httptest.NewRequest(http.MethodPost, "/workspaces/ws-001/mcp/expose-port",
		strings.NewReader("{not-json}"))
	req.Header.Set("Content-Type", "application/json")
	req.SetPathValue("workspaceId", "ws-001")
	req.AddCookie(cookie)

	rec := httptest.NewRecorder()
	s.handleMcpExposePort(rec, req)

	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid JSON body, got %d", rec.Code)
	}
}

// TestMcpExposePort_ValidPortBoundary verifies that the minimum (1) and maximum
// (65535) valid port values are accepted and return 200.
func TestMcpExposePort_ValidPortBoundary(t *testing.T) {
	t.Parallel()

	for _, port := range []int{1, 65535} {
		port := port
		t.Run("boundary port", func(t *testing.T) {
			t.Parallel()
			s := mcpTestServer(t, "https://api.example.com")
			rec := mcpPOST(t, s, "/workspaces/ws-001/mcp/expose-port", "ws-001", true,
				McpExposePortRequest{Port: port}, s.handleMcpExposePort)

			if rec.Code != http.StatusOK {
				t.Fatalf("expected 200 for port %d (boundary), got %d (body: %s)",
					port, rec.Code, rec.Body.String())
			}

			var resp McpExposePortResponse
			decodeJSON(t, rec, &resp)
			if resp.Port != port {
				t.Errorf("Port = %d, want %d", resp.Port, port)
			}
		})
	}
}

// TestMcpExposePort_ExternalURLFormat verifies the external URL embeds the workspace
// ID (lowercased) and the port number in the expected pattern.
func TestMcpExposePort_ExternalURLFormat(t *testing.T) {
	t.Parallel()
	s := mcpTestServer(t, "https://api.sammy.party")

	rec := mcpPOST(t, s, "/workspaces/ws-ABC/mcp/expose-port", "ws-ABC", true,
		McpExposePortRequest{Port: 5173}, s.handleMcpExposePort)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", rec.Code)
	}

	var resp McpExposePortResponse
	decodeJSON(t, rec, &resp)

	want := "https://ws-ws-ABC--5173.sammy.party"
	if resp.ExternalURL != want {
		t.Errorf("ExternalURL = %q, want %q", resp.ExternalURL, want)
	}
}

// ---------- GET /workspaces/{workspaceId}/mcp/diff-summary ----------

func TestMcpDiffSummary_AuthRejection(t *testing.T) {
	t.Parallel()
	s := mcpTestServer(t, "https://api.example.com")

	rec := mcpGET(t, s, "/workspaces/ws-001/mcp/diff-summary", "ws-001", false, s.handleMcpDiffSummary)

	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401, got %d", rec.Code)
	}
}

func TestMcpDiffSummary_WorkspaceNotFound(t *testing.T) {
	t.Parallel()
	s := mcpTestServer(t, "https://api.example.com")

	rec := mcpGET(t, s, "/workspaces/ws-missing/mcp/diff-summary", "ws-missing", true, s.handleMcpDiffSummary)

	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("expected 500 for missing workspace, got %d", rec.Code)
	}

	var errResp map[string]string
	decodeJSON(t, rec, &errResp)
	if !strings.Contains(errResp["error"], "workspace not found") {
		t.Errorf("expected 'workspace not found' in error, got %q", errResp["error"])
	}
}

func TestMcpDiffSummary_WorkspaceNotRunning(t *testing.T) {
	t.Parallel()
	s := mcpTestServer(t, "https://api.example.com")

	s.workspaces["ws-stopped"] = &WorkspaceRuntime{
		ID:     "ws-stopped",
		Status: "stopped",
	}

	rec := mcpGET(t, s, "/workspaces/ws-stopped/mcp/diff-summary", "ws-stopped", true, s.handleMcpDiffSummary)

	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("expected 500 for non-running workspace, got %d", rec.Code)
	}
}

func TestMcpDiffSummary_ContainerModeDisabled(t *testing.T) {
	t.Parallel()
	s := mcpTestServer(t, "https://api.example.com")
	s.config.ContainerMode = false

	s.workspaces["ws-001"] = &WorkspaceRuntime{
		ID:     "ws-001",
		Status: "running",
	}

	rec := mcpGET(t, s, "/workspaces/ws-001/mcp/diff-summary", "ws-001", true, s.handleMcpDiffSummary)

	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("expected 500 when container mode disabled, got %d", rec.Code)
	}
}

// ---------- parseShortstat unit tests ----------

func TestParseShortstat_FullLine(t *testing.T) {
	t.Parallel()

	resp := &McpDiffSummaryResponse{}
	parseShortstat("3 files changed, 10 insertions(+), 5 deletions(-)", resp)

	if resp.FilesChanged != 3 {
		t.Errorf("FilesChanged = %d, want 3", resp.FilesChanged)
	}
	if resp.Insertions != 10 {
		t.Errorf("Insertions = %d, want 10", resp.Insertions)
	}
	if resp.Deletions != 5 {
		t.Errorf("Deletions = %d, want 5", resp.Deletions)
	}
}

func TestParseShortstat_InsertionsOnly(t *testing.T) {
	t.Parallel()

	resp := &McpDiffSummaryResponse{}
	parseShortstat("1 file changed, 7 insertions(+)", resp)

	if resp.FilesChanged != 1 {
		t.Errorf("FilesChanged = %d, want 1", resp.FilesChanged)
	}
	if resp.Insertions != 7 {
		t.Errorf("Insertions = %d, want 7", resp.Insertions)
	}
	if resp.Deletions != 0 {
		t.Errorf("Deletions = %d, want 0", resp.Deletions)
	}
}

func TestParseShortstat_DeletionsOnly(t *testing.T) {
	t.Parallel()

	resp := &McpDiffSummaryResponse{}
	parseShortstat("2 files changed, 3 deletions(-)", resp)

	if resp.FilesChanged != 2 {
		t.Errorf("FilesChanged = %d, want 2", resp.FilesChanged)
	}
	if resp.Insertions != 0 {
		t.Errorf("Insertions = %d, want 0", resp.Insertions)
	}
	if resp.Deletions != 3 {
		t.Errorf("Deletions = %d, want 3", resp.Deletions)
	}
}

func TestParseShortstat_EmptyLine(t *testing.T) {
	t.Parallel()

	resp := &McpDiffSummaryResponse{}
	parseShortstat("", resp)

	if resp.FilesChanged != 0 || resp.Insertions != 0 || resp.Deletions != 0 {
		t.Errorf("expected all zeros for empty input, got %+v", resp)
	}
}

func TestParseShortstat_LargeNumbers(t *testing.T) {
	t.Parallel()

	resp := &McpDiffSummaryResponse{}
	parseShortstat("100 files changed, 5000 insertions(+), 2500 deletions(-)", resp)

	if resp.FilesChanged != 100 {
		t.Errorf("FilesChanged = %d, want 100", resp.FilesChanged)
	}
	if resp.Insertions != 5000 {
		t.Errorf("Insertions = %d, want 5000", resp.Insertions)
	}
	if resp.Deletions != 2500 {
		t.Errorf("Deletions = %d, want 2500", resp.Deletions)
	}
}

func TestParseShortstat_SingleFileChange(t *testing.T) {
	t.Parallel()

	resp := &McpDiffSummaryResponse{}
	parseShortstat("1 file changed", resp)

	if resp.FilesChanged != 1 {
		t.Errorf("FilesChanged = %d, want 1", resp.FilesChanged)
	}
	if resp.Insertions != 0 {
		t.Errorf("Insertions = %d, want 0", resp.Insertions)
	}
	if resp.Deletions != 0 {
		t.Errorf("Deletions = %d, want 0", resp.Deletions)
	}
}

func TestParseShortstat_MalformedInput(t *testing.T) {
	t.Parallel()

	resp := &McpDiffSummaryResponse{}
	// Non-numeric first token — should be silently ignored.
	parseShortstat("many files changed, lots of things", resp)

	// Nothing should crash; values remain at zero.
	if resp.FilesChanged != 0 || resp.Insertions != 0 || resp.Deletions != 0 {
		t.Errorf("expected all zeros for non-numeric input, got %+v", resp)
	}
}

func TestMcpCommandTimeoutsCancelExternalCommands(t *testing.T) {
	t.Parallel()
	s := mcpTestServer(t, "https://api.example.com")
	s.config.Role = config.RoleStandalone

	ctx, cancel := context.WithTimeout(context.Background(), time.Nanosecond)
	defer cancel()
	cmd, err := s.workspaceExecCommand(ctx, "", "", "", "git", "--version")
	if err != nil {
		t.Fatalf("workspaceExecCommand returned error: %v", err)
	}
	if err := cmd.Run(); err == nil {
		t.Fatal("expected command to be canceled by context timeout")
	}
	if ctx.Err() == nil {
		t.Fatal("expected context timeout to be observable")
	}
}
