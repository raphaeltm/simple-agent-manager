package bootstrap

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"

	"github.com/workspace/vm-agent/internal/config"
)

// On a node whose workspaces run on the Docker user's daemon (config.DockerConfig.Rootless),
// the devcontainer CLI runs as that user too, with an environment built here rather than the
// agent's. Everything a repository's devcontainer.json makes the CLI do on the VM then happens
// as that user: initializeCommand, the docker and compose clients reading build contexts,
// env_file and build secrets, and ${localEnv:...} substitution, which sees only the variables
// below. Nodes on root's daemon are unchanged.
//
// Fresh host clones and every host Git step use that same account (host_git.go).
// Existing completed checkouts retain their ownership and edits; no recursive
// migration or privileged Git fallback is attempted for a legacy root-owned clone.

// devcontainerLockfilename is the Features lockfile the devcontainer CLI keeps beside a
// devcontainer.json.
const devcontainerLockfilename = "devcontainer-lock.json"

// devcontainerUserNotice is what a person sees when a repository's initializeCommand runs on
// such a node: in the boot log always, and at the top of the build error if the build fails.
const devcontainerUserNotice = "This repository's initializeCommand runs as the Docker user, " +
	"not root, in the VM checkout. Fresh checkouts are writable; older root-owned checkouts retain their permissions."

// devcontainerUser is the VM account the devcontainer CLI runs as on a rootless node.
type devcontainerUser struct {
	name   string
	uid    uint32
	gid    uint32
	groups []uint32
	home   string
}

// lookupDevcontainerUser resolves the account by name. Tests replace it.
var lookupDevcontainerUser = func(name string) (*devcontainerUser, error) {
	u, err := user.Lookup(name)
	if err != nil {
		return nil, err
	}
	uid, err := parseID(u.Uid)
	if err != nil {
		return nil, fmt.Errorf("user id %q: %w", u.Uid, err)
	}
	gid, err := parseID(u.Gid)
	if err != nil {
		return nil, fmt.Errorf("group id %q: %w", u.Gid, err)
	}
	groupIDs, err := u.GroupIds()
	if err != nil {
		return nil, fmt.Errorf("groups: %w", err)
	}
	groups := make([]uint32, 0, len(groupIDs))
	for _, g := range groupIDs {
		id, err := parseID(g)
		if err != nil {
			return nil, fmt.Errorf("group id %q: %w", g, err)
		}
		groups = append(groups, id)
	}
	return &devcontainerUser{name: u.Username, uid: uid, gid: gid, groups: groups, home: u.HomeDir}, nil
}

func parseID(s string) (uint32, error) {
	n, err := strconv.ParseUint(s, 10, 32)
	return uint32(n), err
}

// devcontainerUserFor returns the account the devcontainer CLI runs as, or nil on a node on
// root's daemon. It fails closed: a rootless node whose Docker user cannot be resolved, or
// resolves to root, gets an error and never a root CLI.
func devcontainerUserFor(cfg *config.Config) (*devcontainerUser, error) {
	if cfg == nil || !cfg.Docker.Rootless() {
		return nil, nil
	}
	name := strings.TrimSpace(cfg.Docker.RootlessUser)
	if name == "" {
		return nil, errors.New("devcontainer CLI: this node runs workspaces on a Docker user's daemon but names no Docker user")
	}
	u, err := lookupDevcontainerUser(name)
	if err != nil {
		return nil, fmt.Errorf("devcontainer CLI: cannot resolve Docker user %s: %w", name, err)
	}
	if u.uid == 0 {
		return nil, fmt.Errorf("devcontainer CLI: Docker user %s is root", name)
	}
	return u, nil
}

// devcontainerCLI returns the command that runs the devcontainer CLI with args: as the agent on
// a node on root's daemon, and as the Docker user with a built environment on a rootless node.
func devcontainerCLI(ctx context.Context, cfg *config.Config, args ...string) (*exec.Cmd, error) {
	// The CLI comes from the VM agent's own PATH, like every other devcontainer call in this package.
	cmd := exec.CommandContext(ctx, "devcontainer", args...) // NOSONAR go:S4036 -- see comment above
	u, err := devcontainerUserFor(cfg)
	if err != nil {
		// Never hand back a command with an error: a caller that missed the error would run it as root.
		return nil, err
	}
	if u == nil {
		return cmd, nil
	}
	env, err := devcontainerUserEnv(u)
	if err != nil {
		return nil, err
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: u.uid, Gid: u.gid, Groups: u.groups}}
	cmd.Env = env
	// The agent's own working directory may be one the Docker user cannot enter, and its home
	// may not exist. The CLI runs initializeCommand in the workspace folder whatever this is.
	cmd.Dir = "/"
	return cmd, nil
}

// devcontainerUserEnv is the whole environment of a devcontainer CLI run as the Docker user.
// Nothing from the agent's environment is passed on except PATH (to find the CLI, node and
// docker) and DOCKER_HOST, which prepareDockerDaemon pointed at this user's daemon.
func devcontainerUserEnv(u *devcontainerUser) ([]string, error) {
	dockerHost := os.Getenv("DOCKER_HOST")
	if dockerHost == "" {
		return nil, errors.New("devcontainer CLI: DOCKER_HOST is not set on a node that runs workspaces on a Docker user's daemon")
	}
	return append(ordinaryUserEnv(u),
		"DOCKER_HOST="+dockerHost,
		"XDG_RUNTIME_DIR=/run/user/"+strconv.FormatUint(uint64(u.uid), 10),
	), nil
}

// ordinaryUserEnv never inherits the host agent's credentials or Git overrides.
// CLI and host Git use the same account, home and executable search path.
func ordinaryUserEnv(u *devcontainerUser) []string {
	path := os.Getenv("PATH")
	if path == "" {
		path = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
	}
	return []string{
		"PATH=" + path,
		"HOME=" + u.home,
		"USER=" + u.name,
		"LOGNAME=" + u.name,
		"LANG=C.UTF-8",
	}
}

// grantToDevcontainerUser lets the account the devcontainer CLI runs as read path, and
// everything under it, so a file the agent wrote for the CLI (an override config, a restored
// build cache) can be read by it. Root keeps ownership and the Docker user's group gets read
// access only, so the Docker user can change nothing in it and nothing in it can be swapped
// while this runs. A node on root's daemon changes nothing.
func grantToDevcontainerUser(cfg *config.Config, path string) error {
	u, err := devcontainerUserFor(cfg)
	if err != nil || u == nil || path == "" {
		return err
	}
	return filepath.WalkDir(path, func(p string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		mode := os.FileMode(0o640)
		switch {
		case d.IsDir():
			mode = 0o750
		case !d.Type().IsRegular():
			return fmt.Errorf("give %s to Docker user %s: not a regular file or directory", p, u.name)
		}
		if err := os.Lchown(p, 0, int(u.gid)); err != nil {
			return fmt.Errorf("give %s to Docker user %s: %w", p, u.name, err)
		}
		if err := os.Chmod(p, mode); err != nil {
			return fmt.Errorf("give %s to Docker user %s: %w", p, u.name, err)
		}
		return nil
	})
}

// grantLockFileToDevcontainerUser creates path for the Docker user's group to open for writing,
// as a lock file the CLI's tools need beside files they otherwise only read. It must not exist.
func grantLockFileToDevcontainerUser(cfg *config.Config, path string) error {
	u, err := devcontainerUserFor(cfg)
	if err != nil || u == nil {
		return err
	}
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL|syscall.O_NOFOLLOW, 0o600)
	if err != nil {
		return fmt.Errorf("create %s for Docker user %s: %w", path, u.name, err)
	}
	if err := errors.Join(f.Chown(0, int(u.gid)), f.Chmod(0o660), f.Close()); err != nil {
		return fmt.Errorf("give %s to Docker user %s: %w", path, u.name, err)
	}
	return nil
}

// openFolderToDevcontainerUser lets the Docker user pass through dir, which root created 0700,
// to reach something granted inside it, without listing it. Every folder above it must already
// be passable by others; if one is not, the Docker user still could not reach it, so this fails.
func openFolderToDevcontainerUser(cfg *config.Config, dir string) error {
	u, err := devcontainerUserFor(cfg)
	if err != nil || u == nil || dir == "" {
		return err
	}
	if err := os.Lchown(dir, 0, int(u.gid)); err != nil {
		return fmt.Errorf("open %s to Docker user %s: %w", dir, u.name, err)
	}
	if err := os.Chmod(dir, 0o710); err != nil {
		return fmt.Errorf("open %s to Docker user %s: %w", dir, u.name, err)
	}
	for parent := filepath.Dir(dir); ; parent = filepath.Dir(parent) {
		info, err := os.Stat(parent)
		if err != nil {
			return fmt.Errorf("open %s to Docker user %s: %w", dir, u.name, err)
		}
		if info.Mode().Perm()&0o001 == 0 {
			return fmt.Errorf("open %s to Docker user %s: %s is not passable by others", dir, u.name, parent)
		}
		if parent == filepath.Dir(parent) {
			return nil
		}
	}
}

// devcontainerLockfileArgs lets the CLI write a Features lockfile in a fresh
// ordinary-owned configuration directory, while retaining legacy safeguards.
// lockfilePath is where the repository's lockfile would be, or "" for
// SAM's own default configuration, whose Features are not pinned. A repository lockfile that
// exists is still read, so its pins hold. A node on root's daemon is unchanged.
func devcontainerLockfileArgs(cfg *config.Config, lockfilePath string) []string {
	if !cfg.Docker.Rootless() {
		return nil
	}
	if lockfilePath != "" {
		if ordinaryConfigDirectory(cfg, filepath.Dir(lockfilePath)) {
			return nil
		}
		// An empty lockfile asks the CLI to fill it in, which it cannot here; it pins nothing.
		if info, err := os.Lstat(lockfilePath); err == nil && info.Size() > 0 {
			return nil
		}
	}
	return []string{"--no-lockfile"}
}

func ordinaryConfigDirectory(cfg *config.Config, dir string) bool {
	u, err := devcontainerUserFor(cfg)
	if err != nil || u == nil {
		return false
	}
	info, err := os.Lstat(dir)
	if err != nil || !info.IsDir() || info.Mode().Perm()&0o300 != 0o300 {
		return false
	}
	st, ok := info.Sys().(*syscall.Stat_t)
	return ok && st.Uid == u.uid
}

// repoDevcontainerLockfilePath is where the devcontainer CLI keeps the Features lockfile of the
// configuration `devcontainer up` picks: beside the named configuration, else beside
// .devcontainer/devcontainer.json, else .devcontainer-lock.json beside .devcontainer.json.
func repoDevcontainerLockfilePath(workspaceDir, devcontainerConfigName string) string {
	if devcontainerConfigName != "" {
		return filepath.Join(filepath.Dir(namedDevcontainerConfigPath(workspaceDir, devcontainerConfigName)), devcontainerLockfilename)
	}
	if _, err := os.Stat(filepath.Join(workspaceDir, devcontainerDirname, devcontainerFilename)); err == nil {
		return filepath.Join(workspaceDir, devcontainerDirname, devcontainerLockfilename)
	}
	return filepath.Join(workspaceDir, ".devcontainer-lock.json")
}

// hasInitializeCommand reports whether a merged devcontainer configuration runs an
// initializeCommand. read-configuration keeps the key as written (it is a host-side hook, not
// image metadata); a string, a non-empty array or a non-empty object all run something.
func hasInitializeCommand(merged map[string]interface{}) bool {
	switch v := merged["initializeCommand"].(type) {
	case string:
		return strings.TrimSpace(v) != ""
	case []interface{}:
		return len(v) > 0
	case map[string]interface{}:
		return len(v) > 0
	default:
		return false
	}
}
