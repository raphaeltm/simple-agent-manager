package server

import (
	"archive/tar"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/workspace/vm-agent/internal/config"
)

// Exercise the real hibernation entry point and the upload/completion boundary.
// A WIP artifact may fit the whole budget while leaving too little for HOME, or not fit at all
// because of a new file: the file is left out and the conversation survives. HOME also survives
// an outright WIP capture rejection.
func TestHibernateSessionSnapshotPreservesHomeWhenWIPRejected(t *testing.T) {
	for _, runtime := range []string{"standalone", "container"} {
		for _, scenario := range []string{"wip-fits-total", "wip-exceeds-total", "remote-unreachable"} {
			t.Run(runtime+"/"+scenario, func(t *testing.T) {
				const totalBudget = 256 << 10
				repo, _, _ := initSnapshotRemoteRepoWithHistory(t, 4096)
				writeLocalTaskWork(t, repo, "sam/preserve-home")
				blobSize := 150 << 10
				if scenario == "wip-exceeds-total" {
					blobSize = 320 << 10
				}
				blob := make([]byte, blobSize)
				if _, err := rand.Read(blob); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(repo, "local-binary.dat"), blob, 0o600); err != nil {
					t.Fatal(err)
				}
				runGit(t, repo, "add", "local-binary.dat")
				if scenario != "remote-unreachable" {
					_, bundle, _, err := createWIPBundle(context.Background(), repo, 1<<20)
					if err != nil {
						t.Fatal(err)
					}
					size := bundleSize(t, bundle)
					_ = os.Remove(bundle)
					if (size > totalBudget) != (scenario == "wip-exceeds-total") {
						t.Fatalf("fixture WIP size %d does not discriminate %s with budget %d", size, scenario, totalBudget)
					}
				} else {
					// Nothing is known to be published either, so a save without the Git host is not possible.
					runGit(t, repo, "remote", "set-url", "origin", filepath.Join(t.TempDir(), "missing-remote.git"))
					for _, ref := range strings.Fields(gitOutput(t, repo, "for-each-ref", "--format=%(refname)", "refs/remotes")) {
						runGit(t, repo, "update-ref", "-d", ref)
					}
				}

				home := t.TempDir()
				const statePath = ".codex/sessions/preserve.jsonl"
				wantState := strings.Repeat("agent session state\n", 8000)
				if err := os.MkdirAll(filepath.Dir(filepath.Join(home, statePath)), 0o755); err != nil {
					t.Fatal(err)
				}
				mustWriteSnapshotFile(t, home, statePath, wantState)
				t.Setenv("HOME", home)
				t.Setenv("CODEX_HOME", "")
				t.Setenv("CLAUDE_CONFIG_DIR", "")
				t.Setenv("XDG_DATA_HOME", "")

				var mu sync.Mutex
				var completion snapshotManifest
				var uploads []string
				var homeArchive []byte
				var uploadedBytes int
				var completionCount int
				controlPlane := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					body, err := io.ReadAll(r.Body)
					if err != nil {
						t.Errorf("read boundary request: %v", err)
						w.WriteHeader(http.StatusBadRequest)
						return
					}
					mu.Lock()
					defer mu.Unlock()
					switch {
					case strings.HasSuffix(r.URL.Path, "/session-snapshot/prepare"):
						_, _ = fmt.Fprintf(w, `{"generation":"01GENERATION","config":{"totalBudgetBytes":%d,"entryThresholdBytes":1048576,"transferIdleTimeoutMs":30000,"jsonBodyMaxBytes":262144},"upload":{"home":"/upload/home","wip":"/upload/wip"}}`, totalBudget)
					case strings.HasPrefix(r.URL.Path, "/upload/"):
						uploads = append(uploads, r.URL.Path)
						uploadedBytes += len(body)
						if uploadedBytes > totalBudget {
							w.WriteHeader(http.StatusRequestEntityTooLarge)
							return
						}
						if r.URL.Path == "/upload/home" {
							homeArchive = append([]byte(nil), body...)
						}
						w.WriteHeader(http.StatusNoContent)
					case strings.HasSuffix(r.URL.Path, "/session-snapshot/complete"):
						var payload struct {
							Manifest snapshotManifest `json:"manifest"`
						}
						if err := json.Unmarshal(body, &payload); err != nil {
							t.Errorf("decode completion: %v", err)
						}
						completion = payload.Manifest
						completionCount++
						_, _ = w.Write([]byte(`{"status":"degraded","degradation":"wip-skipped"}`))
					default:
						w.WriteHeader(http.StatusNoContent)
					}
				}))
				defer controlPlane.Close()

				s := &Server{config: &config.Config{Role: config.RoleStandalone, ControlPlaneURL: controlPlane.URL}}
				input := &sessionSnapshotHandlerInput{
					workspaceID: "ws-1", sessionID: "agent-1", chatSessionID: "chat-1",
					runtimeName: "vm", runtime: &WorkspaceRuntime{ID: "ws-1", WorkspaceDir: repo},
					callbackToken: "token", agentType: "openai-codex", acpSessionID: "acp-1",
				}
				if runtime == "container" {
					input.runtime.WorkspaceDir = t.TempDir()
					input.containerTarget = &containerSnapshotTarget{workDir: repo}
				}
				result, err := s.hibernateSessionSnapshot(context.Background(), input)
				if err != nil {
					t.Fatal(err)
				}
				mu.Lock()
				defer mu.Unlock()
				if scenario != "remote-unreachable" {
					if completion.Status != "available" || completion.Degradation != "none" || len(uploads) != 2 || uploadedBytes > totalBudget {
						t.Fatalf("manifest = %#v, uploads %v (%d bytes), want a complete save", completion, uploads, uploadedBytes)
					}
					if len(completion.LeftOut) != 1 || !completion.LeftOut[0].Important || completion.LeftOut[0].Path != filepath.Join(repo, "local-binary.dat") || completion.LeftOut[0].SizeBytes != int64(blobSize) {
						t.Fatalf("left out %#v, want the binary marked important", completion.LeftOut)
					}
				} else if result["status"] != "degraded" || result["degradation"] != "wip-skipped" || completionCount != 1 || completion.Status != "degraded" || completion.Degradation != "wip-skipped" {
					t.Fatalf("dishonest capture result %#v, manifest %#v, completions %d", result, completion, completionCount)
				}
				if scenario == "remote-unreachable" && (len(uploads) != 1 || uploads[0] != "/upload/home") {
					t.Fatalf("uploads = %v, want only HOME; rejected WIP must never reach PUT", uploads)
				}
				if completion.Artifacts["home"].SizeBytes != int64(len(homeArchive)) || len(homeArchive) == 0 || uploadedBytes > totalBudget {
					t.Fatalf("invalid artifact budget/accounting: uploaded %d, HOME %d, artifacts %#v", uploadedBytes, len(homeArchive), completion.Artifacts)
				}
				if scenario == "remote-unreachable" && len(completion.Skipped) == 0 {
					t.Fatal("WIP rejection has no retained diagnostic")
				}
				reader := tar.NewReader(bytes.NewReader(homeArchive))
				for {
					header, err := reader.Next()
					if err == io.EOF {
						t.Fatal("HOME upload lost agent session file")
					}
					if err != nil {
						t.Fatal(err)
					}
					if header.Name == statePath {
						got, err := io.ReadAll(reader)
						if err != nil || string(got) != wantState {
							t.Fatalf("agent state changed: got %d bytes, want %d, err %v", len(got), len(wantState), err)
						}
						break
					}
				}
			})
		}
	}
}
