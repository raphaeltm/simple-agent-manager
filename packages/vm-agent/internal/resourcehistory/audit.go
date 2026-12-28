package resourcehistory

import (
	"net"
	"regexp"
)

const maxDestinations = 64

var namePattern = regexp.MustCompile("^[a-z0-9][a-z0-9.-]{0,252}$")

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
	FirstSeen int64 `json:"firstSeen"`
	LastSeen  int64 `json:"lastSeen"`
}
type auditBatch struct {
	Rows      []destination `json:"rows"`
	Truncated bool          `json:"truncated"`
}

func (c *Collector) RecordNetworkReport(r NetworkReport) {
	c.mu.Lock()
	defer c.mu.Unlock()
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
		if d.Host == r.Host && d.Port == r.Port {
			d.SentBytes += r.SentBytes
			d.ReceivedBytes += r.ReceivedBytes
			d.Connections += r.Connections
			d.LastSeen = now
			return
		}
	}
	if len(c.audit.Rows) >= maxDestinations {
		c.audit.Truncated = true
		return
	}
	c.audit.Rows = append(c.audit.Rows, destination{NetworkReport: r, FirstSeen: now, LastSeen: now})
}
