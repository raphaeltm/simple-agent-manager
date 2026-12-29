package server

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"
)

type snapshotArtifactCapture struct {
	server            *Server
	target            *containerSnapshotTarget
	workDir, token    string
	prepare           *snapshotPrepareResponse
	threshold, budget int64 // budget is what is left for both artifacts
	total             int64 // the budget before anything was saved
	homeLimits        snapshotHomeLimits
	home              *snapshotHomeArchiver
	conversation      snapshotConversation
	leftOut           []snapshotLeftOutEntry
	idleTimeout       time.Duration
	progress          *snapshotProgressReporter
	manifest          *snapshotManifest
	// failedPhase is the first lifecycle phase whose artifact failed. It names the failed
	// step in the sleep/wake trace of a degraded capture.
	failedPhase string
}

func (c *snapshotArtifactCapture) noteFailure(phase string) {
	if c.failedPhase == "" {
		c.failedPhase = phase
	}
}

// uploadArtifact uploads one artifact while reporting progress. Nothing else reports while
// the PUT streams or waits for the object store's response headers, and the control plane
// abandons a capture that reports nothing for 2 minutes (rule 78 §5).
func (c *snapshotArtifactCapture) uploadArtifact(ctx context.Context, legacyPath, directPath, filePath, step string) (int64, string, error) {
	stop := c.progress.heartbeat(ctx, step)
	defer stop()
	return c.server.uploadSessionSnapshotArtifact(ctx, legacyPath, directPath, filePath, c.token, c.idleTimeout)
}

// capture saves the conversation and the repository work, then fills what is left with optional
// files. The conversation comes first, but if both cannot be saved the repository wins: without the
// conversation the agent starts again from the transcript, and the work is what it cannot get back.
func (c *snapshotArtifactCapture) capture(ctx context.Context) (homeFailed, wipFailed bool) {
	c.total = c.budget
	skipped := len(c.manifest.Skipped)
	c.captureHomeState(ctx)
	repositoryFirst := c.home != nil && c.home.requiredTooBig
	if !repositoryFirst {
		var needed int64
		wipFailed, needed = c.captureWIP(ctx)
		repositoryFirst = c.home != nil && needed > 0 && needed <= c.total
	}
	if repositoryFirst {
		c.home.discard()
		c.home, c.leftOut = nil, nil
		c.budget, c.failedPhase = c.total, ""
		c.manifest.Skipped = c.manifest.Skipped[:skipped]
		wipFailed, _ = c.captureWIP(ctx)
		c.captureHomeState(ctx)
	}
	homeFailed = c.finishHome(ctx)
	applySnapshotLeftOut(c.manifest, c.leftOut)
	return homeFailed, wipFailed
}

// createWIP bundles the repository work, leaving out the biggest new files if it does not fit.
func (c *snapshotArtifactCapture) createWIP(ctx context.Context, gitState *snapshotGitState) (baseCommit, path string, skipped []snapshotSkippedEntry, tooBig int64, err error) {
	fit := &snapshotWIPFit{maxBytes: c.budget, totalBytes: c.total}
	var dropped []snapshotNewFile
	for attempt := 1; ; attempt++ {
		if c.target == nil {
			baseCommit, path, skipped, err = c.server.createWIPBundleWithGitState(ctx, c.workDir, c.threshold, fit, gitState)
		} else {
			baseCommit, path, skipped, err = c.server.createContainerWIPBundleWithGitState(ctx, c.target, c.threshold, fit, c.progress.Report, gitState)
		}
		if !errors.Is(err, errSnapshotBundleTooBig) {
			break
		}
		more := fit.dropBiggest()
		if attempt == snapshotWIPFitAttempts || len(more) == 0 {
			return baseCommit, "", skipped, fit.smallest(), fmt.Errorf("%w: %d > %d", errSnapshotBundleTooBig, fit.bundleBytes, fit.maxBytes)
		}
		dropped = append(dropped, more...)
	}
	overLimit := make(map[string]bool, len(skipped)) // captureWIP lists these
	for _, entry := range skipped {
		overLimit[entry.Path] = true
	}
	for _, file := range dropped {
		if !overLimit[file.path] {
			c.leaveOutOfWIP(file.path, file.bytes)
		}
	}
	return baseCommit, path, skipped, 0, err
}

func (c *snapshotArtifactCapture) leaveOutOfWIP(path string, size int64) {
	c.leftOut = append(c.leftOut, snapshotLeftOutEntry{Path: filepath.Join(c.workDir, filepath.FromSlash(path)), Reason: snapshotLeftOutTooBig, SizeBytes: size, Files: 1, Important: true})
}

// captureWIP saves the repository work. tooBig is the room it needs at least, if it did not fit.
func (c *snapshotArtifactCapture) captureWIP(ctx context.Context) (failed bool, tooBig int64) {
	nextLifecyclePhase(ctx, "wip_capture")
	stop := c.progress.heartbeat(ctx, "wip-capturing")
	defer stop()
	var gitState snapshotGitState
	baseCommit, wipPath, wipSkipped, tooBig, err := c.createWIP(ctx, &gitState)
	c.manifest.BaseCommit = baseCommit
	if baseCommit != "" && err == nil {
		if c.target == nil {
			err = validateCapturedSnapshotGitState(ctx, c.server.standaloneSnapshotGit(c.workDir), gitState)
		} else {
			err = validateCapturedSnapshotGitState(ctx, func(ctx context.Context, env []string, args ...string) (string, error) {
				return c.server.containerGit(ctx, c.target, env, args...)
			}, gitState)
		}
		if err == nil {
			c.manifest.Git = gitState.Git
		}
	}
	for _, entry := range wipSkipped {
		if entry.SizeBytes > 0 {
			// A new file over the per-file limit. The rest of the repository is complete without it.
			c.leaveOutOfWIP(entry.Path, entry.SizeBytes)
			continue
		}
		c.manifest.Skipped = append(c.manifest.Skipped, entry)
	}
	if err != nil {
		c.noteFailure("wip_capture")
		c.manifest.Skipped = append(c.manifest.Skipped, snapshotSkippedEntry{Path: c.workDir, Reason: err.Error()})
		if wipPath != "" {
			_ = os.Remove(wipPath)
		}
		return true, tooBig
	}
	if wipPath == "" {
		return false, 0
	}
	nextLifecyclePhase(ctx, "wip_upload")
	size, sha, uploadErr := c.uploadArtifact(ctx, c.prepare.Upload.WIP, c.prepare.DirectUpload.WIP, wipPath, "wip-uploading")
	_ = os.Remove(wipPath)
	if uploadErr != nil {
		c.noteFailure("wip_upload")
		c.manifest.Skipped = append(c.manifest.Skipped, snapshotSkippedEntry{Path: c.workDir, Reason: uploadErr.Error()})
	} else {
		c.manifest.Artifacts["wip"] = snapshotArtifact{SizeBytes: size, SHA256: sha}
		c.budget -= size
	}
	c.progress.Report(ctx, "wip-upload")
	return uploadErr != nil, 0
}

// snapshotHomeSourceForCapture keeps runtime reads behind one factory. Tests can schedule a
// concurrent writer at the stream boundary without replacing the real runtime reader.
var snapshotHomeSourceForCapture = func(c *snapshotArtifactCapture) snapshotHomeSource {
	if c.target != nil {
		return containerSnapshotHomeSource{server: c.server, target: c.target}
	}
	return localSnapshotHomeSource{homeDir: os.UserHomeDir}
}

// captureHomeState saves the agent's conversation and harness state.
func (c *snapshotArtifactCapture) captureHomeState(ctx context.Context) {
	nextLifecyclePhase(ctx, "home_capture")
	stop := c.progress.heartbeat(ctx, "home-copy")
	defer stop()
	source := snapshotHomeSourceForCapture(c)
	limits := c.homeLimits
	limits.archiveBytes = min(limits.archiveBytes, c.budget)
	home, err := c.captureConsistentHome(ctx, source, limits)
	if err != nil {
		if home != nil {
			home.discard()
		}
		c.failHome("home_capture", err)
		return
	}
	c.home = home
	c.manifest.Skipped = append(c.manifest.Skipped, home.takeSkipped()...)
	c.budget -= home.size()
}

// finishHome fills the room the WIP bundle left with optional files and uploads the archive.
func (c *snapshotArtifactCapture) finishHome(ctx context.Context) (failed bool) {
	if c.home == nil {
		return true
	}
	nextLifecyclePhase(ctx, "home_capture")
	path, contents, err := c.addOptionalHome(ctx)
	if err != nil {
		c.failHome("home_capture", err)
		return true
	}
	defer os.Remove(path)
	nextLifecyclePhase(ctx, "home_upload")
	size, sha, err := c.uploadArtifact(ctx, c.prepare.Upload.Home, c.prepare.DirectUpload.Home, path, "home-uploading")
	c.progress.Report(ctx, "home-upload")
	if err != nil {
		c.failHome("home_upload", err)
		return true
	}
	artifact := snapshotArtifact{SizeBytes: size, SHA256: sha, Compression: c.homeLimits.compression}
	if artifact.Compression != "" {
		artifact.UncompressedBytes = contents
	}
	c.manifest.Artifacts["home"] = artifact
	return false
}

func (c *snapshotArtifactCapture) addOptionalHome(ctx context.Context) (path string, contents int64, err error) {
	stop := c.progress.heartbeat(ctx, "home-copy")
	defer stop()
	if err := c.home.captureOptional(ctx, c.budget+c.home.size()); err != nil {
		c.home.discard()
		return "", 0, err
	}
	c.manifest.Skipped = append(c.manifest.Skipped, c.home.takeSkipped()...)
	c.leftOut = append(c.leftOut, c.home.leftOut...)
	return c.home.finish()
}

func (c *snapshotArtifactCapture) failHome(phase string, err error) {
	c.noteFailure(phase)
	c.manifest.Skipped = append(c.manifest.Skipped, snapshotSkippedEntry{Path: "$HOME", Reason: err.Error()})
}
