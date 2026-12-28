package resourcehistory

import (
	"context"
	"crypto/sha256"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"
)

const (
	StorageFormat = "resource-history-gzip-json-v1"
	SourceVersion = 1

	DefaultSampleInterval = 5 * time.Second
	DefaultChunkInterval  = 15 * time.Minute
	DefaultUploadTimeout  = 10 * time.Second
	DefaultSpoolMaxBytes  = int64(20 * 1024 * 1024)
	DefaultMaxSamples     = 4096
)

type Config struct {
	ControlPlaneURL string
	ProjectID       string
	WorkspaceID     string
	NodeID          string
	SessionID       string
	TaskID          string
	AgentProfileID  string
	SkillID         string
	AgentType       string
	Runtime         string
	SampleInterval  time.Duration
	ChunkInterval   time.Duration
	UploadTimeout   time.Duration
	SpoolDir        string
	SpoolMaxBytes   int64
	MaxSamples      int
	ContainerID     func(context.Context) (string, error)
	CallbackToken   func() string
	HTTPClient      *http.Client
	Logger          *slog.Logger
	Now             func() time.Time
	CgroupRoot      string
	ProcRoot        string
	// ReadCounters measures the workspace in place of ContainerID and its cgroup, where the agent
	// cannot see either (a workspace on a person's own machine).
	ReadCounters func(context.Context) (Counters, error)
	// OwnNetwork enables /proc/self counters only inside an isolated Linux machine slot.
	OwnNetwork bool
}

type Attribution struct {
	ProjectID string
	SessionID string
	TaskID    string
	ProfileID string
	SkillID   string
	AgentType string
	Runtime   string
}

type Collector struct {
	audit        *auditBatch
	auditDrains  map[*NetworkRelay]struct{}
	auditMaxRows int
	cfg          Config

	mu             sync.Mutex
	started        bool
	chunkStartedAt time.Time
	lastSampleAt   time.Time
	lastCounters   *Counters
	cgroupPath     string
	network        networkTarget
	diskUnmeasured bool
	sequence       int64
	rejectedTokens map[string][sha256.Size]byte // protected by the workspace spool lock
	samples        []Sample
	gaps           []map[string]any
	toolSpans      []ToolSpan
	activeTools    map[string]time.Time
	activeToolKind map[string]string
	activeToolName map[string]string
	closed         bool

	cancel   context.CancelFunc
	loopDone chan struct{}
	stopDone chan struct{}
}

type Sample struct {
	T                     int64   `json:"t"`
	IntervalMillis        int64   `json:"intervalMillis,omitempty"`
	CPUMillis             int64   `json:"cpuMillis,omitempty"`
	MemoryBytes           uint64  `json:"memoryBytes,omitempty"`
	MemoryPeakBytes       uint64  `json:"memoryPeakBytes,omitempty"`
	MemoryWorkingSetBytes *uint64 `json:"memoryWorkingSetBytes,omitempty"`
	IOReadBytes           uint64  `json:"ioReadBytes,omitempty"`
	IOWriteBytes          uint64  `json:"ioWriteBytes,omitempty"`
	NetworkReceivedBytes  *uint64 `json:"networkReceivedBytes,omitempty"`
	NetworkSentBytes      *uint64 `json:"networkSentBytes,omitempty"`
	OOM                   uint64  `json:"oom,omitempty"`
	OOMKill               uint64  `json:"oomKill,omitempty"`
	PidsCurrent           uint64  `json:"pidsCurrent,omitempty"`
	CounterReset          bool    `json:"counterReset,omitempty"`
	Unsupported           string  `json:"unsupported,omitempty"`
	Gap                   bool    `json:"gap,omitempty"`
}

type ToolSpan struct {
	ID          string `json:"id"`
	Kind        string `json:"kind,omitempty"`
	ToolName    string `json:"toolName,omitempty"`
	StartedAt   int64  `json:"startedAt"`
	EndedAt     int64  `json:"endedAt,omitempty"`
	Concurrency int    `json:"concurrency,omitempty"`
	Approximate bool   `json:"approximate,omitempty"`
}

type chunkPayload struct {
	Version   int              `json:"version"`
	Samples   []Sample         `json:"samples"`
	ToolSpans []ToolSpan       `json:"toolSpans"`
	Gaps      []map[string]any `json:"gaps,omitempty"`
	Notes     []string         `json:"notes,omitempty"`
}

type summaryPayload struct {
	CPUMeanMillis               *float64 `json:"cpuMeanMillis,omitempty"`
	CPUPeakMillis               *int64   `json:"cpuPeakMillis,omitempty"`
	MemoryMeanBytes             *uint64  `json:"memoryMeanBytes,omitempty"`
	MemoryPeakBytes             *uint64  `json:"memoryPeakBytes,omitempty"`
	MemoryKernelPeakBytes       *uint64  `json:"memoryKernelPeakBytes,omitempty"`
	MemoryWorkingSetMeanBytes   *uint64  `json:"memoryWorkingSetMeanBytes,omitempty"`
	MemoryWorkingSetPeakBytes   *uint64  `json:"memoryWorkingSetPeakBytes,omitempty"`
	MemoryWorkingSetSampleCount int      `json:"memoryWorkingSetSampleCount,omitempty"`
	IOReadBytes                 *uint64  `json:"ioReadBytes,omitempty"`
	IOWriteBytes                *uint64  `json:"ioWriteBytes,omitempty"`
	OOMCount                    *uint64  `json:"oomCount,omitempty"`
	SampleIntervalMillis        int64    `json:"sampleIntervalMillis"`
	WeightedMeanWallMillis      int64    `json:"weightedMeanWallMillis"`
}

type uploadBody struct {
	WorkspaceID       string         `json:"workspaceId"`
	NodeID            string         `json:"nodeId,omitempty"`
	SessionID         string         `json:"sessionId,omitempty"`
	TaskID            string         `json:"taskId,omitempty"`
	AgentProfileID    string         `json:"agentProfileId,omitempty"`
	SkillID           string         `json:"skillId,omitempty"`
	AgentType         string         `json:"agentType,omitempty"`
	Runtime           string         `json:"runtime,omitempty"`
	SourceVersion     int            `json:"sourceVersion"`
	ChunkSequence     int64          `json:"chunkSequence"`
	StartedAt         int64          `json:"startedAt"`
	EndedAt           int64          `json:"endedAt"`
	SampleCount       int            `json:"sampleCount"`
	GapCount          int            `json:"gapCount"`
	ToolSpanCount     int            `json:"toolSpanCount"`
	CompressedBase64  string         `json:"compressedBase64"`
	CompressedBytes   int            `json:"compressedBytes"`
	UncompressedBytes int            `json:"uncompressedBytes"`
	SHA256            string         `json:"sha256"`
	StorageFormat     string         `json:"storageFormat"`
	Completeness      map[string]any `json:"completeness"`
	Summary           summaryPayload `json:"summary"`
}

type permanentUploadError struct{ err error }

func (e permanentUploadError) Error() string { return e.err.Error() }
func (e permanentUploadError) Unwrap() error { return e.err }

func isPermanentUploadError(err error) bool {
	var permanent permanentUploadError
	return errors.As(err, &permanent)
}

func New(cfg Config) *Collector {
	if cfg.SampleInterval <= 0 {
		cfg.SampleInterval = DefaultSampleInterval
	}
	if cfg.ChunkInterval <= 0 {
		cfg.ChunkInterval = DefaultChunkInterval
	}
	if cfg.UploadTimeout <= 0 {
		cfg.UploadTimeout = DefaultUploadTimeout
	}
	if cfg.SpoolMaxBytes <= 0 {
		cfg.SpoolMaxBytes = DefaultSpoolMaxBytes
	}
	if cfg.MaxSamples <= 0 {
		cfg.MaxSamples = DefaultMaxSamples
	}
	if cfg.Runtime == "" {
		cfg.Runtime = "vm"
	}
	if cfg.HTTPClient == nil {
		cfg.HTTPClient = &http.Client{Timeout: cfg.UploadTimeout}
	}
	if cfg.Logger == nil {
		cfg.Logger = slog.Default()
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	if cfg.CgroupRoot == "" {
		cfg.CgroupRoot = "/sys/fs/cgroup"
	}
	if cfg.ProcRoot == "" {
		cfg.ProcRoot = "/proc"
	}
	if cfg.SpoolDir == "" {
		cfg.SpoolDir = "/var/lib/vm-agent/resource-history"
	}
	return &Collector{
		cfg:            cfg,
		auditMaxRows:   defaultAuditMaxRows,
		activeTools:    make(map[string]time.Time),
		activeToolKind: make(map[string]string),
		activeToolName: make(map[string]string),
	}
}

func (c *Collector) Enabled() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.enabledLocked()
}

func (c *Collector) enabledLocked() bool {
	return strings.TrimSpace(c.cfg.ControlPlaneURL) != "" && strings.TrimSpace(c.cfg.ProjectID) != "" && strings.TrimSpace(c.cfg.WorkspaceID) != "" && c.cfg.CallbackToken != nil
}

func (c *Collector) UpdateAttribution(attr Attribution) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if value := strings.TrimSpace(attr.ProjectID); value != "" {
		c.cfg.ProjectID = value
	}
	if value := strings.TrimSpace(attr.SessionID); value != "" {
		c.cfg.SessionID = value
	}
	if value := strings.TrimSpace(attr.TaskID); value != "" {
		c.cfg.TaskID = value
	}
	if value := strings.TrimSpace(attr.ProfileID); value != "" {
		c.cfg.AgentProfileID = value
	}
	if value := strings.TrimSpace(attr.SkillID); value != "" {
		c.cfg.SkillID = value
	}
	if value := strings.TrimSpace(attr.AgentType); value != "" {
		c.cfg.AgentType = value
	}
	if value := strings.TrimSpace(attr.Runtime); value != "" {
		c.cfg.Runtime = value
	}
}

func (c *Collector) Start(parent context.Context) {
	c.mu.Lock()
	if c.closed || !c.enabledLocked() {
		c.mu.Unlock()
		return
	}
	if c.started {
		c.mu.Unlock()
		return
	}
	runCtx, cancel := context.WithCancel(parent)
	c.cancel = cancel
	c.started = true
	c.loopDone = make(chan struct{})
	c.chunkStartedAt = c.cfg.Now()
	c.mu.Unlock()

	if err := os.MkdirAll(c.cfg.SpoolDir, 0o700); err != nil {
		c.cfg.Logger.Warn("resourcehistory: create spool directory failed", "error", err)
	}
	go c.loop(runCtx)
}

func (c *Collector) Stop(ctx context.Context) {
	c.mu.Lock()
	if c.closed {
		done := c.stopDone
		c.mu.Unlock()
		if done != nil {
			select {
			case <-done:
			case <-ctx.Done():
			}
		}
		return
	}
	c.closed = true
	c.stopDone = make(chan struct{})
	done := c.stopDone
	loopDone := c.loopDone
	if c.cancel != nil {
		c.cancel()
	}
	c.mu.Unlock()
	defer close(done)
	// Join sampling and periodic flush before publishing the final chunk. The
	// loop uses the cancelled context, including for any in-flight HTTP upload.
	if loopDone != nil {
		<-loopDone
	}
	c.drainNetworkRelays(ctx)
	c.flush(ctx, true)
}

func (c *Collector) RecordACPToolCall(toolCallID string, status string, kind string, toolName string, at time.Time) {
	if strings.TrimSpace(toolCallID) == "" {
		return
	}
	id := hashedToolID(toolCallID)
	kind = strings.TrimSpace(kind)
	toolName = strings.TrimSpace(toolName)
	terminal := status == "completed" || status == "failed" || status == "cancelled"
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed || !c.enabledLocked() {
		return
	}
	start, active := c.activeTools[id]
	if terminal {
		if !active {
			return
		}
		if kind != "" {
			c.activeToolKind[id] = kind
		}
		if toolName != "" {
			c.activeToolName[id] = toolName
		}
		delete(c.activeTools, id)
		spanKind := c.activeToolKind[id]
		spanToolName := c.activeToolName[id]
		delete(c.activeToolKind, id)
		delete(c.activeToolName, id)
		c.toolSpans = append(c.toolSpans, ToolSpan{ID: id, Kind: spanKind, ToolName: spanToolName, StartedAt: start.UnixMilli(), EndedAt: at.UnixMilli(), Concurrency: len(c.activeTools) + 1})
		return
	}
	if active {
		if kind != "" {
			c.activeToolKind[id] = kind
		}
		if toolName != "" {
			c.activeToolName[id] = toolName
		}
		return
	}
	c.activeTools[id] = at
	c.activeToolKind[id] = kind
	c.activeToolName[id] = toolName
}

func (c *Collector) ReconcileACPToolCalls(at time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.enabledLocked() {
		return
	}
	for id, start := range c.activeTools {
		kind := c.activeToolKind[id]
		c.toolSpans = append(c.toolSpans, ToolSpan{ID: id, Kind: kind, ToolName: c.activeToolName[id], StartedAt: start.UnixMilli(), EndedAt: at.UnixMilli(), Approximate: true})
	}
	c.activeTools = make(map[string]time.Time)
	c.activeToolKind = make(map[string]string)
	c.activeToolName = make(map[string]string)
}

func (c *Collector) loop(ctx context.Context) {
	defer close(c.loopDone)
	ticker := time.NewTicker(c.cfg.SampleInterval)
	defer ticker.Stop()
	c.sample(ctx)
	c.retrySpool(ctx)
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			c.sample(ctx)
			if c.shouldFlush() {
				c.flush(ctx, false)
			} else {
				c.retrySpool(ctx)
			}
		}
	}
}

func (c *Collector) shouldFlush() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.samples) >= c.cfg.MaxSamples || (!c.chunkStartedAt.IsZero() && c.cfg.Now().Sub(c.chunkStartedAt) >= c.cfg.ChunkInterval)
}

func (c *Collector) sample(ctx context.Context) {
	now := c.cfg.Now()
	var sample Sample
	if counters, err := c.readCounters(ctx); err != nil {
		sample = Sample{T: now.UnixMilli(), Unsupported: err.Error()}
		c.mu.Lock()
		c.lastCounters = nil // the use of several intervals must not look like that of the next one
		c.mu.Unlock()
	} else {
		sample = c.sampleFromCounters(now, counters)
	}

	c.mu.Lock()
	if !c.lastSampleAt.IsZero() {
		expected := c.cfg.SampleInterval * 2
		if now.Sub(c.lastSampleAt) > expected {
			sample.Gap = true
			c.gaps = append(c.gaps, map[string]any{"startedAt": c.lastSampleAt.UnixMilli(), "endedAt": now.UnixMilli(), "reason": "sampler_delay"})
		}
	}
	c.lastSampleAt = now
	c.samples = append(c.samples, sample)
	c.mu.Unlock()
}

func (c *Collector) sampleFromCounters(now time.Time, counters Counters) Sample {
	c.mu.Lock()
	defer c.mu.Unlock()
	sample := Sample{
		T:                     now.UnixMilli(),
		MemoryBytes:           counters.MemoryCurrent,
		MemoryPeakBytes:       counters.MemoryPeak,
		MemoryWorkingSetBytes: counters.MemoryWorkingSet,
	}
	sample.PidsCurrent = counters.PidsCurrent
	if c.lastCounters != nil {
		sample.IntervalMillis = now.Sub(c.lastSampleAt).Milliseconds()
		sample.NetworkReceivedBytes, sample.NetworkSentBytes = networkDelta(c.lastCounters.network, counters.network)
		if counters.CPUUsageUsec >= c.lastCounters.CPUUsageUsec {
			sample.CPUMillis = int64((counters.CPUUsageUsec - c.lastCounters.CPUUsageUsec) / 1000)
		} else {
			sample.CounterReset = true
		}
		if counters.IOReadBytes >= c.lastCounters.IOReadBytes {
			sample.IOReadBytes = counters.IOReadBytes - c.lastCounters.IOReadBytes
		} else {
			sample.CounterReset = true
		}
		if counters.IOWriteBytes >= c.lastCounters.IOWriteBytes {
			sample.IOWriteBytes = counters.IOWriteBytes - c.lastCounters.IOWriteBytes
		} else {
			sample.CounterReset = true
		}
		if counters.OOM >= c.lastCounters.OOM {
			sample.OOM = counters.OOM - c.lastCounters.OOM
		}
		if counters.OOMKill >= c.lastCounters.OOMKill {
			sample.OOMKill = counters.OOMKill - c.lastCounters.OOMKill
		}
	}
	c.diskUnmeasured = counters.DiskUnmeasured
	copyCounters := counters
	c.lastCounters = &copyCounters
	return sample
}
