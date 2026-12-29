package acp

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/workspace/vm-agent/internal/config"
)

// How a workspace container got its agent, as reported in logs and lifecycle events.
const (
	agentSourcePresent = "already-installed"
	agentSourceCopy    = "vm-copy"
	agentSourceNetwork = "network"
)

const (
	agentCopyContainer = "sam-agent-copy"
	agentCopySuffix    = ".tar"
	agentCopyTmpPrefix = ".tmp-"
	agentCopyPidsLimit = "1024"
	// Docker's default weight is 1024: preparing a copy yields to every workspace.
	agentCopyCPUShares = "128"
	// When memory runs out, preparing a copy is the first thing to go.
	agentCopyOOMScore = "1000"
	// agentCopyNotForContainer is the exit code of a receive script that refuses a container the
	// copy cannot serve. Other failures are faults.
	agentCopyNotForContainer = 3
	agentCopyCleanupTimeout  = 30 * time.Second
)

var errAgentCopyNotForContainer = errors.New("this container cannot use the copy")

// A staging directory is created by mktemp inside the container, whose owner controls the output.
var agentCopyStagingPattern = regexp.MustCompile(`^/[A-Za-z0-9._/@+-]*/\.sam-agent-copy\.[A-Za-z0-9]{6}$`)

// AgentCopyConfig configures AgentCopies.
type AgentCopyConfig struct {
	Dir            string
	PrepareTimeout time.Duration
	// InstallTimeout ends a stuck copy while there is still time for the network install.
	InstallTimeout time.Duration
	MinFreeBytes   int64
}

// AgentCopies keeps installed coding agents on a rented VM's own disk, so that only the first
// container on the VM installs an agent from the network. Every other container gets its own copy:
// SAM's workspace containers are privileged and could make a shared read-only mount writable, so
// they never see the stored file. A stored copy is built in a throwaway container from SAM's
// default image and pins, never from a workspace. Nil means every container uses the network.
type AgentCopies struct {
	cfg AgentCopyConfig

	// lifecycle ends preparations when the VM agent stops.
	lifecycle context.Context
	stop      context.CancelFunc

	// prepareGate lets one copy be prepared at a time.
	prepareGate  sync.Mutex
	preparations sync.WaitGroup

	mu         sync.Mutex
	preparing  map[string]bool
	containers map[string]chan struct{}
}

func NewAgentCopies(cfg AgentCopyConfig) *AgentCopies {
	// What a VM agent that was killed while preparing left behind; its container ends by itself.
	unfinished, _ := filepath.Glob(filepath.Join(cfg.Dir, agentCopyTmpPrefix+"*"))
	for _, path := range unfinished {
		_ = os.Remove(path)
	}
	lifecycle, stop := context.WithCancel(context.Background())
	return &AgentCopies{cfg: cfg, lifecycle: lifecycle, stop: stop, preparing: map[string]bool{}, containers: map[string]chan struct{}{}}
}

// Stop ends the preparation in progress, starts no other, and waits until ctx ends for the
// throwaway container to be removed: ending the docker client does not end its container. It can be
// called more than once.
func (c *AgentCopies) Stop(ctx context.Context) {
	if c == nil {
		return
	}
	c.mu.Lock()
	c.stop()
	c.mu.Unlock()
	done := make(chan struct{})
	go func() {
		c.preparations.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-ctx.Done():
	}
}

// agentCopySpec describes one agent. Its scripts are literals built from this release's pins.
type agentCopySpec struct {
	agent    string
	prepare  string // throwaway container: installs the agent, writes a tar archive to stdout
	receive  string // workspace container: unpacks stdin beside the target, prints the directory
	activate string // workspace container: moves the unpacked agent ($1) into place
}

// id changes with the image name and the pinned install script.
func (s agentCopySpec) id() string {
	sum := sha256.Sum256([]byte(config.DefaultDevcontainerImage + "\n" + s.prepare))
	return s.agent + "-" + hex.EncodeToString(sum[:8])
}

// agentInstallTarget is one workspace container that needs an agent.
type agentInstallTarget struct {
	dockerPath  string
	containerID string
	spec        agentCopySpec
	installed   func() error // whether the exact pinned agent runs there
	network     func() error // the ordinary install, which must keep working on its own
}

// ensure puts the agent into the container, from this VM's copy when there is a usable one. A copy
// that is missing, damaged or incompatible never fails the install: the network install runs.
func (c *AgentCopies) ensure(ctx context.Context, target agentInstallTarget) (string, error) {
	if target.installed() == nil {
		return agentSourcePresent, nil
	}
	if c == nil {
		return agentSourceNetwork, target.network()
	}
	release, err := c.lockContainer(ctx, target.containerID)
	if err != nil {
		return "", err
	}
	defer release()
	if target.installed() == nil {
		return agentSourcePresent, nil
	}
	started := time.Now()
	stored := c.find(target.spec)
	if stored != "" {
		err := c.copyInto(ctx, stored, target)
		if err == nil {
			err = target.installed()
		}
		if err == nil {
			slog.Info("Agent copied from this VM", "agent", target.spec.agent, "durationMs", time.Since(started).Milliseconds())
			return agentSourceCopy, nil
		}
		if ctx.Err() != nil {
			return "", ctx.Err()
		}
		level := slog.LevelWarn
		if errors.Is(err, errAgentCopyNotForContainer) {
			level = slog.LevelInfo
		}
		slog.Log(ctx, level, "Agent copy not used; installing from the network", "agent", target.spec.agent,
			"durationMs", time.Since(started).Milliseconds(), "error", err)
	}
	started = time.Now()
	if err := target.network(); err != nil {
		return "", err
	}
	slog.Info("Agent installed from the network", "agent", target.spec.agent, "durationMs", time.Since(started).Milliseconds())
	// After the install, not before: this chat must not compete with the preparation for the network.
	c.prepareInBackground(target.dockerPath, target.spec)
	return agentSourceNetwork, nil
}

// lockContainer serializes installs into one container; other containers do not wait.
func (c *AgentCopies) lockContainer(ctx context.Context, containerID string) (func(), error) {
	c.mu.Lock()
	gate := c.containers[containerID]
	if gate == nil {
		gate = make(chan struct{}, 1)
		c.containers[containerID] = gate
	}
	c.mu.Unlock()
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case gate <- struct{}{}:
		return func() { <-gate }, nil
	}
}

// find returns the stored copy for spec. The name carries the archive's SHA-256, and the file gets
// that name only once it is complete and on disk.
func (c *AgentCopies) find(spec agentCopySpec) string {
	matches, _ := filepath.Glob(filepath.Join(c.cfg.Dir, spec.id()+".*"+agentCopySuffix))
	if len(matches) == 0 {
		return ""
	}
	return matches[0]
}

func storedDigest(path string) string {
	name := strings.TrimSuffix(filepath.Base(path), agentCopySuffix)
	return name[strings.LastIndex(name, ".")+1:]
}

// copyInto unpacks a stored copy beside its target and activates it only after the whole archive
// matched its digest.
func (c *AgentCopies) copyInto(ctx context.Context, stored string, target agentInstallTarget) error {
	file, err := os.Open(stored)
	if err != nil {
		return err
	}
	defer file.Close()
	limit := c.cfg.InstallTimeout
	if deadline, ok := ctx.Deadline(); ok {
		limit = min(limit, time.Until(deadline)/2) // the network install must still fit
	}
	receiveCtx, cancel := context.WithTimeout(ctx, limit)
	defer cancel()
	digest := sha256.New()
	receive := exec.CommandContext(receiveCtx, target.dockerPath, "exec", "-i", "-u", "root", target.containerID, "sh", "-c", target.spec.receive)
	receive.Stdin = io.TeeReader(file, digest)
	var stdout, stderr tailBuffer
	receive.Stdout, receive.Stderr = &stdout, &stderr
	err = receive.Run()
	var exit *exec.ExitError
	if errors.As(err, &exit) && exit.ExitCode() == agentCopyNotForContainer {
		return fmt.Errorf("%w: %s", errAgentCopyNotForContainer, stderr.String())
	}
	// tar can stop before the end of the file. A damaged file goes whether or not it unpacked, or
	// it would keep a new copy from being prepared.
	_, readErr := io.Copy(digest, file)
	damaged := readErr == nil && hex.EncodeToString(digest.Sum(nil)) != storedDigest(stored)
	if damaged {
		_ = os.Remove(stored)
	}
	if err != nil {
		return fmt.Errorf("unpack (stored copy damaged: %t): %w: %s", damaged, err, stderr.String())
	}
	staging := stdout.String()
	if !agentCopyStagingPattern.MatchString(staging) {
		return errors.New("unpack: unexpected staging directory")
	}
	if damaged || readErr != nil {
		_ = exec.CommandContext(ctx, target.dockerPath, "exec", "-u", "root", target.containerID, "rm", "-rf", staging).Run()
		return errors.Join(errors.New("the stored copy is damaged"), readErr)
	}
	// Without the limit for unpacking: ending the docker client does not end the script, which would
	// then change the same folders as the network install.
	activate := exec.CommandContext(ctx, target.dockerPath, "exec", "-u", "root", target.containerID, "sh", "-c", target.spec.activate, "sh", staging)
	activate.Stdout, activate.Stderr = &stderr, &stderr
	if err := activate.Run(); err != nil {
		return fmt.Errorf("activate: %w: %s", err, stderr.String())
	}
	return nil
}

// prepareInBackground stores a copy for the next containers. It belongs to the VM, not to the chat
// whose install triggered it, so it takes no context from there.
func (c *AgentCopies) prepareInBackground(dockerPath string, spec agentCopySpec) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.lifecycle.Err() != nil || c.preparing[spec.agent] || c.find(spec) != "" {
		return
	}
	c.preparing[spec.agent] = true
	c.preparations.Add(1)
	go func() {
		defer c.preparations.Done()
		defer func() {
			c.mu.Lock()
			delete(c.preparing, spec.agent)
			c.mu.Unlock()
		}()
		c.prepareGate.Lock()
		defer c.prepareGate.Unlock()
		ctx, cancel := context.WithTimeout(c.lifecycle, c.cfg.PrepareTimeout)
		defer cancel()
		started := time.Now()
		size, err := c.prepare(ctx, dockerPath, spec)
		if err != nil {
			slog.Warn("Agent copy not prepared; containers keep installing this agent from the network",
				"agent", spec.agent, "durationMs", time.Since(started).Milliseconds(), "error", err)
			return
		}
		slog.Info("Agent copy prepared", "agent", spec.agent, "bytes", size, "durationMs", time.Since(started).Milliseconds())
	}()
}

func (c *AgentCopies) prepare(ctx context.Context, dockerPath string, spec agentCopySpec) (int64, error) {
	if err := os.MkdirAll(c.cfg.Dir, 0o700); err != nil {
		return 0, err
	}
	c.removeStale(spec)
	if err := c.requireFreeSpace(); err != nil {
		return 0, err
	}
	image, err := pullImageByDigest(ctx, dockerPath, config.DefaultDevcontainerImage)
	if err != nil {
		return 0, err
	}
	removeContainer := func() {
		cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), agentCopyCleanupTimeout)
		defer cancel()
		_ = exec.CommandContext(cleanup, dockerPath, "rm", "--force", agentCopyContainer).Run()
	}
	removeContainer() // left behind by an agent that was killed while preparing
	defer removeContainer()

	file, err := os.CreateTemp(c.cfg.Dir, agentCopyTmpPrefix)
	if err != nil {
		return 0, err
	}
	defer os.Remove(file.Name())
	defer file.Close()
	digest := sha256.New()
	var stderr tailBuffer
	run := exec.CommandContext(ctx, dockerPath, agentCopyRunArgs(spec, image, c.cfg.PrepareTimeout)...)
	run.Stdout = io.MultiWriter(file, digest)
	run.Stderr = &stderr
	if err := run.Run(); err != nil {
		return 0, fmt.Errorf("install in a throwaway container: %w: %s", err, stderr.String())
	}
	info, err := file.Stat()
	if err != nil {
		return 0, err
	}
	if err := errors.Join(file.Sync(), file.Close()); err != nil {
		return 0, err
	}
	final := filepath.Join(c.cfg.Dir, spec.id()+"."+hex.EncodeToString(digest.Sum(nil))+agentCopySuffix)
	return info.Size(), os.Rename(file.Name(), final)
}

var agentCopyDigestPattern = regexp.MustCompile(`(?m)^Digest: (sha256:[0-9a-f]{64})\r?$`)

// pullImageByDigest returns a tagged image by the digest its registry serves now. The local tag is
// not enough: a workspace that builds images on this VM can put its own image under that name.
func pullImageByDigest(ctx context.Context, dockerPath, image string) (string, error) {
	pull := exec.CommandContext(ctx, dockerPath, "pull", image)
	var out tailBuffer
	pull.Stdout, pull.Stderr = &out, &out
	if err := pull.Run(); err != nil {
		return "", fmt.Errorf("pull %s: %w: %s", image, err, out.String())
	}
	digest := agentCopyDigestPattern.FindStringSubmatch(out.String())
	if digest == nil {
		return "", fmt.Errorf("pull %s: no digest reported", image)
	}
	return image[:strings.LastIndex(image, ":")] + "@" + digest[1], nil
}

// agentCopyRunArgs runs the packages' own install scripts, so the container gets no mounts, no
// capabilities and nothing from any workspace. Docker would also write the whole archive to its log
// if there were one.
func agentCopyRunArgs(spec agentCopySpec, image string, limit time.Duration) []string {
	return []string{"run", "--rm", "--name", agentCopyContainer, "--log-driver", "none", "--pull", "never",
		"--user", "0:0", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", agentCopyPidsLimit,
		"--cpu-shares", agentCopyCPUShares, "--oom-score-adj", agentCopyOOMScore,
		// Its own limit, for when the VM agent is killed meanwhile.
		"--entrypoint", "timeout", image, "--kill-after=10", strconv.FormatFloat(limit.Seconds(), 'f', -1, 64), "bash", "-c", spec.prepare}
}

// removeStale deletes unfinished files and other versions of this agent. No container uses a
// stored file after its install, so nothing can still need them.
func (c *AgentCopies) removeStale(spec agentCopySpec) {
	entries, err := os.ReadDir(c.cfg.Dir)
	if err != nil {
		return
	}
	for _, entry := range entries {
		name := entry.Name()
		if strings.HasPrefix(name, agentCopyTmpPrefix) || strings.HasPrefix(name, spec.agent+"-") {
			_ = os.Remove(filepath.Join(c.cfg.Dir, name))
		}
	}
}

func (c *AgentCopies) requireFreeSpace() error {
	var stat syscall.Statfs_t
	if err := syscall.Statfs(c.cfg.Dir, &stat); err != nil {
		return fmt.Errorf("read free disk space: %w", err)
	}
	free := int64(stat.Bavail) * int64(stat.Bsize) // The field types differ between systems.
	if free < c.cfg.MinFreeBytes {
		return fmt.Errorf("not enough disk to keep a copy: %d bytes free, %d needed", free, c.cfg.MinFreeBytes)
	}
	return nil
}

const agentCopyErrorBytes = 400

// tailBuffer keeps the end of a command's output, however much a container writes.
type tailBuffer struct{ data []byte }

func (b *tailBuffer) Write(p []byte) (int, error) {
	b.data = append(b.data, p...)
	if len(b.data) > agentCopyErrorBytes {
		b.data = append([]byte(nil), b.data[len(b.data)-agentCopyErrorBytes:]...)
	}
	return len(p), nil
}

func (b *tailBuffer) String() string { return strings.TrimSpace(string(b.data)) }
