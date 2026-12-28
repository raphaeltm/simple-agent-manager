package resourcehistory

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"
)

// A distinct endpoint and file suffix keep destinations out of the long-lived
// resource archive even if either the API or the agent rolls back.
type auditUpload struct {
	WorkspaceID   string      `json:"workspaceId"`
	NodeID        string      `json:"nodeId,omitempty"`
	ChunkSequence int64       `json:"chunkSequence"`
	StartedAt     int64       `json:"startedAt"`
	EndedAt       int64       `json:"endedAt"`
	NetworkAudit  *auditBatch `json:"networkAudit"`
}

const (
	resourceSuffix = ".json"
	auditSuffix    = ".audit"
	// Match the ceiling for operations.networkAuditRetentionDays in
	// admin-settings-core-definitions.ts. The API applies any shorter window.
	maxAuditAge = 7 * 24 * time.Hour
)

func (c *Collector) flush(ctx context.Context, final bool) {
	unlock := acquireSpoolLock(c.cfg.SpoolDir)
	defer unlock()
	resource, audit := c.buildUploads(final)
	if resource != nil {
		if err := c.writeSpool(*resource); err != nil {
			c.cfg.Logger.Warn("resourcehistory: spool write failed", "error", err)
		}
	}
	if audit != nil {
		if err := c.writeSpoolFile(audit.ChunkSequence, auditSuffix, audit); err != nil {
			c.cfg.Logger.Warn("resourcehistory: audit spool write failed", "error", err)
		}
	}
	c.retrySpoolLocked(ctx)
}

func (c *Collector) buildUploads(final bool) (*uploadBody, *auditUpload) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(c.samples) == 0 && len(c.toolSpans) == 0 && c.audit == nil {
		return nil, nil
	}
	started := c.chunkStartedAt
	if started.IsZero() {
		started = c.cfg.Now()
	}
	ended := c.cfg.Now()
	samples := append([]Sample(nil), c.samples...)
	spans := append([]ToolSpan(nil), c.toolSpans...)
	gaps := append([]map[string]any(nil), c.gaps...)
	c.loadSequenceLocked()
	sequence := c.sequence
	c.sequence++
	c.persistSequenceLocked()
	c.samples = nil
	c.toolSpans = nil
	c.gaps = nil
	c.chunkStartedAt = ended
	var audit *auditUpload
	if c.audit != nil {
		audit = &auditUpload{
			WorkspaceID: c.cfg.WorkspaceID, NodeID: c.cfg.NodeID, ChunkSequence: sequence,
			StartedAt: started.UnixMilli(), EndedAt: ended.UnixMilli(), NetworkAudit: c.audit,
		}
		c.audit = nil
	}
	if len(samples) == 0 && len(spans) == 0 {
		return nil, audit
	}
	payload := chunkPayload{Version: SourceVersion, Samples: samples, ToolSpans: spans, Gaps: gaps, Notes: []string{"cpuMillis/ioReadBytes/ioWriteBytes are per-sample deltas from monotonic cgroup counters", "tool spans are workload-overlap correlation, not per-process causal attribution"}}
	uncompressed, err := json.Marshal(payload)
	if err != nil {
		c.cfg.Logger.Warn("resourcehistory: marshal payload failed", "error", err)
		return nil, audit
	}
	compressed, err := gzipBytes(uncompressed)
	if err != nil {
		c.cfg.Logger.Warn("resourcehistory: gzip payload failed", "error", err)
		return nil, audit
	}
	digest := sha256.Sum256(compressed)
	body := uploadBody{
		WorkspaceID: c.cfg.WorkspaceID, NodeID: c.cfg.NodeID, SessionID: c.cfg.SessionID, TaskID: c.cfg.TaskID,
		AgentProfileID: c.cfg.AgentProfileID, SkillID: c.cfg.SkillID, AgentType: c.cfg.AgentType, Runtime: c.cfg.Runtime,
		SourceVersion: SourceVersion, ChunkSequence: sequence, StartedAt: started.UnixMilli(), EndedAt: ended.UnixMilli(),
		SampleCount: len(samples), GapCount: len(gaps), ToolSpanCount: len(spans), CompressedBase64: base64.StdEncoding.EncodeToString(compressed),
		CompressedBytes: len(compressed), UncompressedBytes: len(uncompressed), SHA256: hex.EncodeToString(digest[:]), StorageFormat: StorageFormat,
		Completeness: c.completeness(samples, final), Summary: summarize(samples, c.cfg.SampleInterval),
	}
	if c.diskUnmeasured {
		body.Completeness["diskUnmeasured"] = true
		body.Summary.IOReadBytes, body.Summary.IOWriteBytes = nil, nil
	}
	return &body, audit
}

// completeness describes this chunk alone. "unsupported" says why nothing in it was measured; one
// missed sample among others only makes it partial, and keeps its own reason.
func (c *Collector) completeness(samples []Sample, final bool) map[string]any {
	status, unsupported := "complete", ""
	for _, sample := range samples {
		if sample.Unsupported != "" {
			status, unsupported = "partial", sample.Unsupported
		}
	}
	if slices.ContainsFunc(samples, func(sample Sample) bool { return sample.Unsupported == "" }) {
		unsupported = ""
	}
	return map[string]any{"status": status, "finalFlush": final, "unsupported": unsupported, "nodeLossMayLoseUnflushedWindow": true, "source": c.source()}
}

func (c *Collector) source() string {
	if c.cfg.ReadCounters != nil {
		return "machine"
	}
	return "cgroup-v2"
}

// summarize counts only what was measured: a sample without an answer is not a use of 0. Processor time
// also needs the sample before it.
func summarize(samples []Sample, interval time.Duration) summaryPayload {
	var totalCPU int64
	var peakCPU int64
	var totalMem uint64
	var peakMem uint64
	var kernelPeak uint64
	var totalWorkingSet uint64
	var peakWorkingSet uint64
	var workingSetSamples, measured, cpuSamples int
	var read uint64
	var write uint64
	var oom uint64
	var weightedWall int64
	for _, s := range samples {
		if s.Unsupported != "" {
			continue
		}
		measured++
		if s.IntervalMillis > 0 {
			cpuSamples++
		}
		totalCPU += s.CPUMillis
		peakCPU = max(peakCPU, s.CPUMillis)
		totalMem += s.MemoryBytes
		peakMem = max(peakMem, s.MemoryBytes)
		kernelPeak = max(kernelPeak, s.MemoryPeakBytes)
		if s.MemoryWorkingSetBytes != nil {
			totalWorkingSet += *s.MemoryWorkingSetBytes
			peakWorkingSet = max(peakWorkingSet, *s.MemoryWorkingSetBytes)
			workingSetSamples++
		}
		read += s.IOReadBytes
		write += s.IOWriteBytes
		oom += s.OOM + s.OOMKill
		weightedWall += s.IntervalMillis
	}
	out := summaryPayload{SampleIntervalMillis: interval.Milliseconds(), WeightedMeanWallMillis: weightedWall}
	if cpuSamples > 0 {
		meanCPU := float64(totalCPU) / float64(cpuSamples)
		out.CPUMeanMillis = &meanCPU
		out.CPUPeakMillis = &peakCPU
	}
	if measured > 0 {
		meanMem := totalMem / uint64(measured)
		out.MemoryMeanBytes = &meanMem
		out.MemoryPeakBytes = &peakMem
		out.MemoryKernelPeakBytes = &kernelPeak
		if workingSetSamples > 0 {
			meanWorkingSet := totalWorkingSet / uint64(workingSetSamples)
			out.MemoryWorkingSetMeanBytes = &meanWorkingSet
			out.MemoryWorkingSetPeakBytes = &peakWorkingSet
			out.MemoryWorkingSetSampleCount = workingSetSamples
		}
		out.IOReadBytes = &read
		out.IOWriteBytes = &write
		out.OOMCount = &oom
	}
	return out
}

func (c *Collector) sequencePath() string {
	return filepath.Join(c.cfg.SpoolDir, ".sequence")
}

func isSpoolFile(entry os.DirEntry) bool {
	return entry.Type().IsRegular() && (filepath.Ext(entry.Name()) == resourceSuffix || filepath.Ext(entry.Name()) == auditSuffix)
}

func (c *Collector) loadSequenceLocked() {
	// Recheck the shared sequence under the spool lock on every flush. A
	// successor can have published while this collector drained its relays.
	maxSequence := c.sequence
	if maxSequence == 0 {
		maxSequence = c.cfg.Now().UnixMilli()
	}
	if data, err := os.ReadFile(c.sequencePath()); err == nil {
		if parsed, parseErr := strconv.ParseInt(strings.TrimSpace(string(data)), 10, 64); parseErr == nil && parsed > maxSequence {
			maxSequence = parsed
		}
	}
	entries, err := os.ReadDir(c.cfg.SpoolDir)
	if err == nil {
		for _, entry := range entries {
			if !isSpoolFile(entry) {
				continue
			}
			sequenceText := strings.TrimSuffix(entry.Name(), filepath.Ext(entry.Name()))
			if parsed, parseErr := strconv.ParseInt(sequenceText, 10, 64); parseErr == nil && parsed >= maxSequence {
				maxSequence = parsed + 1
			}
		}
	}
	c.sequence = maxSequence
}

func (c *Collector) persistSequenceLocked() {
	if err := os.MkdirAll(c.cfg.SpoolDir, 0o700); err != nil {
		c.cfg.Logger.Warn("resourcehistory: create sequence directory failed", "error", err)
		return
	}
	path := c.sequencePath()
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, []byte(strconv.FormatInt(c.sequence, 10)), 0o600); err != nil {
		c.cfg.Logger.Warn("resourcehistory: write sequence failed", "error", err)
		return
	}
	if err := os.Rename(tmp, path); err != nil {
		c.cfg.Logger.Warn("resourcehistory: persist sequence failed", "error", err)
	}
}

func (c *Collector) writeSpool(body uploadBody) error {
	return c.writeSpoolFile(body.ChunkSequence, resourceSuffix, body)
}

func (c *Collector) writeSpoolFile(sequence int64, suffix string, body any) error {
	if err := os.MkdirAll(c.cfg.SpoolDir, 0o700); err != nil {
		return err
	}
	data, err := json.Marshal(body)
	if err != nil {
		return err
	}
	path := filepath.Join(c.cfg.SpoolDir, fmt.Sprintf("%020d%s", sequence, suffix))
	tmp, err := os.CreateTemp(c.cfg.SpoolDir, ".chunk-*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmp.Name(), path); err != nil {
		return err
	}
	return c.enforceSpoolBudget()
}

func (c *Collector) enforceSpoolBudget() error {
	entries, err := os.ReadDir(c.cfg.SpoolDir)
	if err != nil {
		return err
	}
	type fileInfo struct {
		name string
		size int64
		mod  time.Time
	}
	var files []fileInfo
	var total int64
	for _, e := range entries {
		if !isSpoolFile(e) {
			continue
		}
		info, err := e.Info()
		if err != nil {
			continue
		}
		files = append(files, fileInfo{e.Name(), info.Size(), info.ModTime()})
		total += info.Size()
	}
	// A stalled audit backend must never evict queued resource samples.
	sort.Slice(files, func(i, j int) bool {
		if filepath.Ext(files[i].name) != filepath.Ext(files[j].name) {
			return filepath.Ext(files[i].name) == auditSuffix
		}
		return files[i].mod.Before(files[j].mod)
	})
	for total > c.cfg.SpoolMaxBytes && len(files) > 0 {
		victim := files[0]
		files = files[1:]
		if err := os.Remove(filepath.Join(c.cfg.SpoolDir, victim.name)); err == nil {
			total -= victim.size
		}
	}
	return nil
}

func (c *Collector) retrySpool(ctx context.Context) {
	// Hold ownership through reading, uploading and removing each spool file.
	unlock := acquireSpoolLock(c.cfg.SpoolDir)
	defer unlock()
	c.retrySpoolLocked(ctx)
}

func (c *Collector) retrySpoolLocked(ctx context.Context) {
	entries, err := os.ReadDir(c.cfg.SpoolDir)
	if err != nil {
		return
	}
	// os.ReadDir returns sequence-sorted names. Always drain ordinary samples
	// first. Give the entire audit backlog at most one sampling interval per
	// tick, also capped by the same timeout used for resource uploads.
	drainSpool[uploadBody](ctx, c, entries, resourceSuffix, "workspace-resource-history")
	auditCtx, cancel := context.WithTimeout(ctx, min(c.cfg.UploadTimeout, c.cfg.SampleInterval))
	defer cancel()
	drainSpool[auditUpload](auditCtx, c, entries, auditSuffix, "workspace-network-audit")
}

func drainSpool[T uploadBody | auditUpload](ctx context.Context, c *Collector, entries []os.DirEntry, suffix, endpoint string) {
	for _, entry := range entries {
		if ctx.Err() != nil {
			return
		}
		name := entry.Name()
		if !entry.Type().IsRegular() || filepath.Ext(name) != suffix {
			continue
		}
		path := filepath.Join(c.cfg.SpoolDir, name)
		data, err := os.ReadFile(path)
		if err != nil {
			continue
		}
		var body T
		if err := json.Unmarshal(data, &body); err != nil {
			_ = os.Remove(path)
			continue
		}
		if err := c.upload(ctx, endpoint, body); err != nil {
			if isPermanentUploadError(err) {
				c.cfg.Logger.Warn("resourcehistory: dropping permanently rejected spool file", "file", name, "error", err)
				_ = os.Remove(path)
				continue
			}
			c.cfg.Logger.Debug("resourcehistory: upload failed", "error", err)
			return
		}
		_ = os.Remove(path)
	}
}

func (c *Collector) upload(parent context.Context, endpoint string, body any) error {
	if audit, ok := body.(auditUpload); ok && c.cfg.Now().Sub(time.UnixMilli(audit.EndedAt)) >= maxAuditAge {
		return permanentUploadError{err: errors.New("audit window expired")}
	}
	c.mu.Lock()
	callbackToken := c.cfg.CallbackToken
	controlPlaneURL := c.cfg.ControlPlaneURL
	projectID := c.cfg.ProjectID
	uploadTimeout := c.cfg.UploadTimeout
	httpClient := c.cfg.HTTPClient
	c.mu.Unlock()
	if callbackToken == nil {
		return errors.New("missing callback token")
	}
	token := strings.TrimSpace(callbackToken())
	if token == "" {
		return errors.New("missing callback token")
	}
	digest := sha256.Sum256([]byte(token))
	if c.rejectedTokens[endpoint] == digest {
		return errors.New("waiting for replacement callback token")
	}
	ctx, cancel := context.WithTimeout(parent, uploadTimeout)
	defer cancel()
	payload, err := json.Marshal(body)
	if err != nil {
		return err
	}
	url := strings.TrimRight(controlPlaneURL, "/") + "/api/projects/" + projectID + "/" + endpoint
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(payload))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := httpClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		return nil
	}
	// Never log a response that might echo a destination.
	err = fmt.Errorf("%s status %d", endpoint, resp.StatusCode)
	switch resp.StatusCode {
	case http.StatusUnauthorized:
		if c.rejectedTokens == nil {
			c.rejectedTokens = make(map[string][sha256.Size]byte)
		}
		c.rejectedTokens[endpoint] = digest
		return err
	case http.StatusTooManyRequests, http.StatusRequestTimeout:
		return err
	}
	if resp.StatusCode >= 400 && resp.StatusCode < 500 {
		return permanentUploadError{err: err}
	}
	return err
}

func gzipBytes(raw []byte) ([]byte, error) {
	var buf bytes.Buffer
	writer := gzip.NewWriter(&buf)
	if _, err := writer.Write(raw); err != nil {
		_ = writer.Close()
		return nil, err
	}
	if err := writer.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func hashedToolID(raw string) string {
	digest := sha256.Sum256([]byte(raw))
	return hex.EncodeToString(digest[:])[:16]
}
