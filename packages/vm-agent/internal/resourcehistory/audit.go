package resourcehistory

import (
	"net"
	"regexp"
	"slices"
)

// Match the runtime asset contract. Older control planes omit the limit.
const (
	defaultAuditMaxRows = 64
	maxAuditRows        = 128
)

// SetNetworkAuditMaxRows also applies a reduced limit to a chunk already in progress.
func (c *Collector) SetNetworkAuditMaxRows(limit int) {
	if limit < 1 || limit > maxAuditRows {
		limit = defaultAuditMaxRows
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.auditMaxRows = limit
	a := c.audit
	if a == nil {
		return
	}
	if extra := len(a.Rows) - limit; extra > 0 {
		a.Rows = slices.Delete(a.Rows, 0, extra)
		a.Truncated = true
	}
	if extra := len(a.Previews) - limit; extra > 0 {
		a.Previews = slices.Delete(a.Previews, 0, extra)
		a.Truncated = true
	}
}

var namePattern = regexp.MustCompile("^[a-z0-9_][a-z0-9_.-]{0,252}$")

type NetworkReport struct {
	Host          string `json:"host"`
	Port          int    `json:"port"`
	Connections   int    `json:"connections"`
	SentBytes     int    `json:"sentBytes"`
	ReceivedBytes int    `json:"receivedBytes"`
	Incomplete    bool   `json:"-"`
}
type destination struct {
	NetworkReport
	SessionID string `json:"sessionId,omitempty"`
	FirstSeen int64  `json:"firstSeen"`
	LastSeen  int64  `json:"lastSeen"`
}
type auditBatch struct {
	Previews  []preview     `json:"previews,omitempty"`
	Rows      []destination `json:"rows"`
	Truncated bool          `json:"truncated"`
}

type preview struct {
	Source   string `json:"source"`
	Port     int    `json:"port"`
	Requests int    `json:"requests"`
	LastSeen int64  `json:"lastSeen"`
}

var countryPattern = regexp.MustCompile("^[A-Z]{2}$")

// Keep the oldest tuple first. Observation order breaks ties within a millisecond.
func markNewest[T any](entries []T, index int) {
	entry := entries[index]
	copy(entries[index:], entries[index+1:])
	entries[len(entries)-1] = entry
}

func (c *Collector) RecordPreview(source string, port int) {
	if source != "Unknown" && !countryPattern.MatchString(source) {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return
	}
	if c.audit == nil {
		c.audit = &auditBatch{Rows: []destination{}}
	}
	now := c.cfg.Now().UnixMilli()
	for i := range c.audit.Previews {
		p := &c.audit.Previews[i]
		if p.Source == source && p.Port == port {
			p.Requests++
			p.LastSeen = now
			markNewest(c.audit.Previews, i)
			return
		}
	}
	if len(c.audit.Previews) >= c.auditMaxRows {
		c.audit.Truncated = true
		c.audit.Previews = slices.Delete(c.audit.Previews, 0, 1)
	}
	c.audit.Previews = append(c.audit.Previews, preview{Source: source, Port: port, Requests: 1, LastSeen: now})
}

func (c *Collector) RecordNetworkReport(r NetworkReport) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.closed {
		c.recordNetworkReportLocked("", r)
	}
}

func (c *Collector) recordNetworkReportLocked(sessionID string, r NetworkReport) {
	if c.audit == nil {
		c.audit = &auditBatch{Rows: []destination{}}
	}
	if r.Incomplete || r.Port < 1 || r.Port > 65535 || r.Connections < 0 || r.Connections > 1 || r.SentBytes < 0 || r.ReceivedBytes < 0 || (!namePattern.MatchString(r.Host) && net.ParseIP(r.Host) == nil) {
		c.audit.Truncated = true
		return
	}
	now := c.cfg.Now().UnixMilli()
	for i := range c.audit.Rows {
		d := &c.audit.Rows[i]
		if d.SessionID == sessionID && d.Host == r.Host && d.Port == r.Port {
			d.SentBytes += r.SentBytes
			d.ReceivedBytes += r.ReceivedBytes
			d.Connections += r.Connections
			d.LastSeen = now
			markNewest(c.audit.Rows, i)
			return
		}
	}
	if len(c.audit.Rows) >= c.auditMaxRows {
		c.audit.Truncated = true
		c.audit.Rows = slices.Delete(c.audit.Rows, 0, 1)
	}
	c.audit.Rows = append(c.audit.Rows, destination{NetworkReport: r, SessionID: sessionID, FirstSeen: now, LastSeen: now})
}
