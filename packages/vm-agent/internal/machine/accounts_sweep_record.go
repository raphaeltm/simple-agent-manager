package machine

// What the last walk that ended did, for the service's log and `machine accounts`.

import (
	"encoding/json"
	"log/slog"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"time"
)

// sweepRecord is what the last walk that ended did, for the service's log and `machine accounts`.
type sweepRecord struct {
	Ended     time.Time `json:"ended"`
	Began     time.Time `json:"began"`
	Numbers   []int     `json:"numbers"`
	Places    int       `json:"places"`
	Entries   int       `json:"entries"`
	Checks    int       `json:"checks"`
	Removed   int       `json:"removed"`
	Emptied   int       `json:"emptied"`
	TakenAway int       `json:"takenAway"`
	Stuck     int       `json:"stuck"`
	StuckAt   []string  `json:"stuckAt,omitempty"`
	Blind     int       `json:"blind"`
	Skipped   int       `json:"skipped"`
	SkippedAt []string  `json:"skippedAt,omitempty"`
	// Kept counts the folders of the users that macOS keeps from being removed, left emptied for the
	// next chat with the number (keptByMacOS).
	Kept   int      `json:"kept"`
	KeptAt []string `json:"keptAt,omitempty"`
}

func (l Layout) sweepRecord() string { return filepath.Join(l.State(), "sweep.json") }

func (p *sweepPass) record() {
	r := sweepRecord{Ended: time.Now(), Began: p.started, Numbers: p.numbers, Places: len(p.roots), Entries: p.entries,
		Checks: p.round, Blind: len(p.blind), Skipped: len(p.skipped), Kept: len(p.kept)}
	for _, t := range p.tally {
		r.Removed, r.Emptied, r.Stuck, r.TakenAway = r.Removed+t.removed, r.Emptied+t.emptied, r.Stuck+t.stuckN, r.TakenAway+t.takenAway
		r.StuckAt = append(r.StuckAt, t.stuck[:min(len(t.stuck), sweepRecordSkippedLimit-len(r.StuckAt))]...)
	}
	skipped := slices.Sorted(maps.Keys(p.skipped))
	r.SkippedAt = skipped[:min(len(skipped), sweepRecordSkippedLimit)]
	kept := slices.Sorted(maps.Keys(p.kept))
	r.KeptAt = kept[:min(len(kept), sweepRecordSkippedLimit)]
	slog.Info("machine: a walk for files of released workspaces ended", "numbers", r.Numbers, "places", r.Places,
		"entries", r.Entries, "checks", r.Checks, "removed", r.Removed, "emptied", r.Emptied, "takenAway", r.TakenAway, "stuck", r.Stuck,
		"blind", r.Blind, "skipped", r.Skipped, "kept", r.Kept, "took", r.Ended.Sub(r.Began).Round(time.Second))
	data, err := json.Marshal(r)
	if err == nil {
		if err = os.MkdirAll(p.layout.State(), 0o700); err == nil {
			err = writePrivate(p.layout.sweepRecord(), append(data, '\n'))
		}
	}
	if err != nil {
		slog.Warn("machine: could not record the walk for files", "error", err)
	}
}
