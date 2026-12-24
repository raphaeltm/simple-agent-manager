package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/persistence"
)

// gitHubJobEnv is the part of a start request the control plane adds for
// `github: { access }`. apps/api/tests/unit/services/github-job-environment.test.ts
// pins the same file to what buildGitHubJobEnvironment() returns.
type gitHubJobEnv struct {
	SecretNames []string          `json:"secretNames"`
	ManagedEnv  []secretExecEnv   `json:"managedEnv"`
	Env         map[string]string `json:"env"`
}

func loadGitHubJobEnv(t *testing.T) gitHubJobEnv {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("testdata", "github_job_env.json"))
	if err != nil {
		t.Fatal(err)
	}
	var env gitHubJobEnv
	if err := json.Unmarshal(raw, &env); err != nil {
		t.Fatal(err)
	}
	return env
}

// gitHubJobFixture runs jobs through the real start handler, with a gh that
// reports its token. In a container from an earlier vm-agent, that build's gh
// wrapper (VM) or shim (Instant) is in front of it. The workspace's own credential helper answers every host and logs each call.
type gitHubJobFixture struct {
	start       func(secretExecRequest) (int, secretExecSnapshot)
	dir         string
	ambientLog  string
	dockerCalls func() []string
}

func newGitHubJobFixture(t *testing.T, runtime confinementRuntime, earlierContainer bool) gitHubJobFixture {
	t.Helper()
	root := t.TempDir()
	home, repo, bin := filepath.Join(root, "home"), filepath.Join(root, "repo"), filepath.Join(root, "bin")
	for _, dir := range []string{home, repo, bin} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	writeScript := func(path, script string) {
		t.Helper()
		if err := os.WriteFile(path, []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	f := gitHubJobFixture{dir: repo, ambientLog: filepath.Join(root, "ambient.log")}
	helper := filepath.Join(root, "git-credential-sam")
	writeScript(helper, "#!/bin/sh\n[ \"$1\" = get ] || exit 0\nsed -n 's/^host=//p' >> '"+f.ambientLog+"'\n"+
		"printf 'username=x-access-token\\npassword=workspace-credential\\n'\n")

	s, key := secretExecTestServer(t)
	store, err := persistence.Open(filepath.Join(root, "jobs.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	s.store = store
	containerID := ""
	realGh := filepath.Join(bin, "gh")
	if earlierContainer {
		realGh = filepath.Join(bin, "gh.real")
		inFront := map[confinementRuntime]string{confinementStandalone: earlierGhShim, confinementDevcontainer: earlierGhWrapper}[runtime]
		writeScript(filepath.Join(bin, "gh"), strings.NewReplacer("{{ real_gh }}", realGh, "{{ credential_helper }}", helper).Replace(inFront))
	}
	writeScript(realGh, "#!/bin/sh\nprintf '%s' \"${GH_TOKEN:-}\"\n")
	switch runtime {
	case confinementStandalone:
		gitConfig := exec.Command("git", "config", "--file", filepath.Join(home, ".gitconfig"), "credential.helper", helper)
		if out, err := gitConfig.CombinedOutput(); err != nil {
			t.Fatalf("git config: %v: %s", err, out)
		}
		s.secretExecBaseEnv = hermeticEnv("HOME="+home, "PATH="+bin+string(os.PathListSeparator)+os.Getenv("PATH"), "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL="+filepath.Join(home, ".gitconfig"), "GIT_TERMINAL_PROMPT=0")
	case confinementDevcontainer:
		containerID = confinementContainerID
		devcontainer, calls := fakeDevcontainerDockerCLI(t)
		f.dockerCalls = calls
		// An earlier container names the session-start token in its files and environment.
		sessionToken := ""
		if earlierContainer {
			sessionToken = "session-start-token"
		}
		docker := filepath.Join(bin, "docker")
		writeScript(docker, "#!/bin/sh\nif [ \"$3\" = cat ]; then echo \"export GH_TOKEN='"+sessionToken+"'\"; exit 0; fi\nexec '"+devcontainer+"' \"$@\"\n")
		previous := dockerBinaryPath
		dockerBinaryPath = docker
		t.Cleanup(func() { dockerBinaryPath = previous })
		// docker exec gives a process the container's environment, where SAM's
		// helper is set through GIT_CONFIG_COUNT (bootstrap's containerEnv).
		for name, value := range map[string]string{
			"HOME": home, "PATH": bin + string(os.PathListSeparator) + os.Getenv("PATH"), "GH_TOKEN": sessionToken, "GITHUB_TOKEN": sessionToken,
			"GIT_TERMINAL_PROMPT": "0",
			"GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": os.DevNull, "GIT_CONFIG_PARAMETERS": "",
			"GIT_CONFIG_COUNT": "2",
			"GIT_CONFIG_KEY_0": "credential.helper", "GIT_CONFIG_VALUE_0": helper,
			"GIT_CONFIG_KEY_1": "credential.useHttpPath", "GIT_CONFIG_VALUE_1": "true",
		} {
			t.Setenv(name, value)
		}
	default:
		t.Fatalf("unknown runtime %q", runtime)
	}
	s.secretExecContextResolver = func(context.Context, string, string) (string, string, string, error) {
		return containerID, "", repo, nil
	}
	f.start = func(input secretExecRequest) (int, secretExecSnapshot) {
		t.Helper()
		raw, err := json.Marshal(input)
		if err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequest(http.MethodPost, "/workspaces/ws/mcp/secret-exec", bytes.NewReader(raw))
		req.SetPathValue("workspaceId", "ws")
		req.Header.Set("Authorization", "Bearer "+signWorkspaceCreateNodeToken(t, key, s.config.NodeID, "ws"))
		req.Header.Set("X-SAM-Node-Id", s.config.NodeID)
		req.Header.Set("X-SAM-Workspace-Id", "ws")
		rec := httptest.NewRecorder()
		s.handleMcpSecretExecStart(rec, req)
		var snapshot secretExecSnapshot
		if rec.Code >= 300 {
			return rec.Code, snapshot
		}
		for deadline := time.Now().Add(20 * time.Second); time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
			job, err := store.GetJob(input.JobID)
			if err != nil {
				t.Fatal(err)
			}
			if job != nil && job.CompletedAt != "" {
				if err := json.Unmarshal([]byte(job.ResultJSON), &snapshot); err != nil {
					t.Fatal(err)
				}
				return rec.Code, snapshot
			}
		}
		t.Fatal("job did not finish")
		return rec.Code, snapshot
	}
	return f
}

func (f gitHubJobFixture) read(t *testing.T, name string) string {
	t.Helper()
	data, err := os.ReadFile(name)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		t.Fatal(err)
	}
	return string(data)
}

const gitHubJobCommand = `
printf x >> runs
gh pr view > gh-token
fill() { printf 'protocol=https\nhost=%s\npath=o/r.git\n\n' "$1" | git credential fill | sed -n 's/^password=//p'; }
fill github.com > git-token
fill sam-git.example > other-host-token
printf '%s' "$GITHUB_TOKEN" > github-token
git config --get credential.useHttpPath > use-http-path
echo "raw: $(cat gh-token)"
echo "header: $(printf 'x-access-token:%s' "$GH_TOKEN" | base64)" >&2
`

func gitHubJobRequest(env gitHubJobEnv, id string) secretExecRequest {
	command := gitHubJobCommand
	return secretExecRequest{
		JobID: "sx-" + strings.Repeat(id, 64), SessionID: "session", Fingerprint: strings.Repeat("e", 64),
		Command: &command, Shell: "sh", TimeoutMs: 15000,
		SecretNames: env.SecretNames, ManagedEnv: env.ManagedEnv, Env: env.Env,
	}
}

func forEachGitHubJobContainer(t *testing.T, check func(t *testing.T, f gitHubJobFixture, earlier bool)) {
	t.Helper()
	for _, runtime := range []confinementRuntime{confinementStandalone, confinementDevcontainer} {
		for _, earlier := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s/earlier=%t", runtime, earlier), func(t *testing.T) {
				check(t, newGitHubJobFixture(t, runtime, earlier), earlier)
			})
		}
	}
}

// Not parallel: the VM case replaces the process environment and docker path.
func TestGitHubJobEnvironmentReachesGhAndGitOnEveryRuntime(t *testing.T) {
	forEachGitHubJobContainer(t, func(t *testing.T, f gitHubJobFixture, _ bool) {
		request := gitHubJobRequest(loadGitHubJobEnv(t), "a")
		code, snapshot := f.start(request)
		if code != http.StatusAccepted || snapshot.Status != "completed" {
			t.Fatalf("start = %d, status = %q, stderr = %q", code, snapshot.Status, snapshot.Stderr)
		}
		assertJobUsedGitHubToken(t, f)
		if snapshot.Stdout != "raw: [REDACTED]\n" || snapshot.Stderr != "header: [REDACTED]\n" || !snapshot.Redacted {
			t.Errorf("output not redacted: stdout=%q stderr=%q", snapshot.Stdout, snapshot.Stderr)
		}
		if f.dockerCalls != nil {
			assertContainerJobKeptGitConfig(t, f)
		}
		assertRetryDoesNotRunAgain(t, f, request)
	})
}

func assertJobUsedGitHubToken(t *testing.T, f gitHubJobFixture) {
	t.Helper()
	for name, want := range map[string]string{
		"gh-token": "synthetic-job-token", "git-token": "synthetic-job-token\n", "github-token": "synthetic-job-token",
		// Another host still gets the workspace's own helper, never the job's token.
		"other-host-token": "workspace-credential\n",
	} {
		if got := f.read(t, filepath.Join(f.dir, name)); got != want {
			t.Errorf("%s = %q, want %q", name, got, want)
		}
	}
	if got := f.read(t, f.ambientLog); got != "sam-git.example\n" {
		t.Errorf("workspace credential helper was asked for %q, want only the other host", got)
	}
}

func assertContainerJobKeptGitConfig(t *testing.T, f gitHubJobFixture) {
	t.Helper()
	if got := f.read(t, filepath.Join(f.dir, "use-http-path")); got != "true\n" {
		t.Errorf("container git config lost: useHttpPath = %q", got)
	}
	if calls := strings.Join(f.dockerCalls(), "\n"); !strings.Contains(calls, "exec -i") || strings.Contains(calls, "synthetic-job-token") {
		t.Errorf("docker calls must run the job without naming its token")
	}
}

// A retried start carries a newly minted token. It must not run the command again.
func assertRetryDoesNotRunAgain(t *testing.T, f gitHubJobFixture, request secretExecRequest) {
	t.Helper()
	request.ManagedEnv = append([]secretExecEnv(nil), request.ManagedEnv...)
	request.ManagedEnv[0].Value = "second-job-token"
	if code, _ := f.start(request); code != http.StatusOK {
		t.Fatalf("retry = %d, want 200", code)
	}
	if got := f.read(t, filepath.Join(f.dir, "runs")); got != "x" {
		t.Errorf("command ran %d times, want 1", len(got))
	}
}

// The control: without the added environment the same job uses the workspace's
// own credential, so the assertions above observe the injection.
func TestJobWithoutGitHubEnvironmentKeepsWorkspaceCredentials(t *testing.T) {
	forEachGitHubJobContainer(t, func(t *testing.T, f gitHubJobFixture, earlier bool) {
		code, snapshot := f.start(gitHubJobRequest(gitHubJobEnv{}, "b"))
		if code != http.StatusAccepted {
			t.Fatalf("start = %d", code)
		}
		// git keeps the workspace's credential. gh has it only through an
		// earlier build's wrapper or shim; now it has none.
		ghToken, helperCalls := "", "github.com\nsam-git.example\n"
		if earlier {
			ghToken, helperCalls = "workspace-credential", "github.com\n"+helperCalls
		}
		if got := f.read(t, filepath.Join(f.dir, "gh-token")); got != ghToken {
			t.Errorf("gh token = %q, want %q (stderr %q)", got, ghToken, snapshot.Stderr)
		}
		if got := f.read(t, filepath.Join(f.dir, "git-token")); got != "workspace-credential\n" {
			t.Errorf("git token = %q", got)
		}
		if got := f.read(t, f.ambientLog); got != helperCalls {
			t.Errorf("workspace credential helper calls = %q, want %q", got, helperCalls)
		}
	})
}
