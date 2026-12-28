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
	"io"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"
)

func (c *Collector) flush(ctx context.Context, final bool) {
	unlock := acquireSpoolLock(c.cfg.SpoolDir)
	defer unlock()
	body, ok := c.buildUpload(final)
	if !ok {
		return
	}
	if err := c.writeSpool(body); err != nil {
		c.cfg.Logger.Warn("resourcehistory: spool write failed", "error", err)
		return
	}
	c.retrySpoolLocked(ctx)
}

func (c *Collector) buildUpload(final bool) (uploadBody, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(c.samples) == 0 && len(c.toolSpans) == 0 && !final {
		return uploadBody{}, false
	}
	if len(c.samples) == 0 && len(c.toolSpans) == 0 {
		return uploadBody{}, false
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
	payload := chunkPayload{Version: SourceVersion, Samples: samples, ToolSpans: spans, Gaps: gaps, Notes: []string{"cpuMillis/ioReadBytes/ioWriteBytes are per-sample deltas from monotonic cgroup counters", "tool spans are workload-overlap correlation, not per-process causal attribution"}}
	payload.NetworkAudit, c.audit = c.audit, nil
	uncompressed, err := json.Marshal(payload)
	if err != nil {
		c.cfg.Logger.Warn("resourcehistory: marshal payload failed", "error", err)
		return uploadBody{}, false
	}
	compressed, err := gzipBytes(uncompressed)
	if err != nil {
		c.cfg.Logger.Warn("resourcehistory: gzip payload failed", "error", err)
		return uploadBody{}, false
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
	return body, true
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
		if s.CPUMillis > peakCPU {
			peakCPU = s.CPUMillis
		}
		totalMem += s.MemoryBytes
		if s.MemoryBytes > peakMem {
			peakMem = s.MemoryBytes
		}
		if s.MemoryPeakBytes > kernelPeak {
			kernelPeak = s.MemoryPeakBytes
		}
		if s.MemoryWorkingSetBytes != nil {
			totalWorkingSet += *s.MemoryWorkingSetBytes
			if *s.MemoryWorkingSetBytes > peakWorkingSet {
				peakWorkingSet = *s.MemoryWorkingSetBytes
			}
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

func (c *Collector) loadSequenceLocked() {
	if c.sequence > 0 {
		return
	}
	maxSequence := c.cfg.Now().UnixMilli()
	if data, err := os.ReadFile(c.sequencePath()); err == nil {
		if parsed, parseErr := strconv.ParseInt(strings.TrimSpace(string(data)), 10, 64); parseErr == nil && parsed > maxSequence {
			maxSequence = parsed
		}
	}
	entries, err := os.ReadDir(c.cfg.SpoolDir)
	if err == nil {
		for _, entry := range entries {
			if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
				continue
			}
			sequenceText := strings.TrimSuffix(entry.Name(), ".json")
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
	if err := os.MkdirAll(c.cfg.SpoolDir, 0o700); err != nil {
		return err
	}
	data, err := json.Marshal(body)
	if err != nil {
		return err
	}
	path := filepath.Join(c.cfg.SpoolDir, fmt.Sprintf("%020d.json", body.ChunkSequence))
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
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".json") {
			continue
		}
		info, err := e.Info()
		if err != nil {
			continue
		}
		files = append(files, fileInfo{e.Name(), info.Size(), info.ModTime()})
		total += info.Size()
	}
	sort.Slice(files, func(i, j int) bool { return files[i].mod.Before(files[j].mod) })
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
	names := make([]string, 0, len(entries))
	for _, e := range entries {
		if !e.IsDir() && strings.HasSuffix(e.Name(), ".json") {
			names = append(names, e.Name())
		}
	}
	sort.Strings(names)
	for _, name := range names {
		select {
		case <-ctx.Done():
			return
		default:
		}
		path := filepath.Join(c.cfg.SpoolDir, name)
		data, err := os.ReadFile(path)
		if err != nil {
			continue
		}
		var body uploadBody
		if err := json.Unmarshal(data, &body); err != nil {
			_ = os.Remove(path)
			continue
		}
		if err := c.upload(ctx, body); err != nil {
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

func (c *Collector) upload(parent context.Context, body uploadBody) error {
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
	ctx, cancel := context.WithTimeout(parent, uploadTimeout)
	defer cancel()
	payload, err := json.Marshal(body)
	if err != nil {
		return err
	}
	url := strings.TrimRight(controlPlaneURL, "/") + "/api/projects/" + projectID + "/workspace-resource-history"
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
	bodyBytes, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
	err = fmt.Errorf("control plane status %d: %s", resp.StatusCode, strings.TrimSpace(string(bodyBytes)))
	if resp.StatusCode >= 400 && resp.StatusCode < 500 && resp.StatusCode != http.StatusTooManyRequests {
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
