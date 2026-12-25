package persistence

import (
	"encoding/json"
	"strings"
	"testing"
)

const syntheticGenerated = "abcDEF1234567890abcDEF1234567890"

// Filtering the serialized text matched across the escaped quote and stored a
// record that no longer parsed, so every later read of the job failed.
func TestStoredResultStaysValidJSON(t *testing.T) {
	store, err := Open(tempDBPath(t))
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	type result struct {
		Output string `json:"output"`
		Token  any    `json:"token"`
		Count  int64  `json:"count"`
	}
	for name, output := range map[string]string{
		"quoted assignment": `API_TOKEN="x"`,
		"bearer header":     "Authorization: Bearer " + syntheticGenerated + "\\\n\"next\"",
		"trailing escape":   `password=\`,
		"nested JSON":       `{"secret":"a\"b","ok":true}`,
	} {
		t.Run(name, func(t *testing.T) {
			raw, _ := json.Marshal(result{Output: output, Token: 42, Count: 9007199254740993})
			if err := store.UpsertJob(JobRecord{ID: name, Kind: "build", Status: "running"}); err != nil {
				t.Fatal(err)
			}
			if err := store.CompleteJob(name, "completed", "", "", string(raw)); err != nil {
				t.Fatal(err)
			}
			job, err := store.GetJob(name)
			if err != nil {
				t.Fatal(err)
			}
			var got result
			if err := json.Unmarshal([]byte(job.ResultJSON), &got); err != nil {
				t.Fatalf("stored result does not parse: %v", err)
			}
			if got.Token != "[REDACTED]" || got.Count != 9007199254740993 {
				t.Fatalf("token masked=%v count=%d", got.Token == "[REDACTED]", got.Count)
			}
			if !strings.Contains(got.Output, "[REDACTED]") || strings.Contains(got.Output, syntheticGenerated) {
				t.Fatal("the store's own filters no longer apply")
			}
		})
	}
}

// The other two writers of a JSON record filter it the same way.
func TestStoredJobAndEventJSONStayValid(t *testing.T) {
	store, err := Open(tempDBPath(t))
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	raw, _ := json.Marshal(map[string]string{"output": `API_TOKEN="x"`, "next": "kept"})
	if err := store.UpsertJob(JobRecord{ID: "job", Kind: "build", Status: "running", ResultJSON: string(raw)}); err != nil {
		t.Fatal(err)
	}
	if err := store.AddJobEvent("job", JobEventRecord{EventType: "step", DetailJSON: string(raw)}); err != nil {
		t.Fatal(err)
	}
	job, err := store.GetJob("job")
	if err != nil {
		t.Fatal(err)
	}
	events, err := store.ListJobEvents("job")
	if err != nil || len(events) != 1 {
		t.Fatalf("events=%d err=%v", len(events), err)
	}
	for name, stored := range map[string]string{"job": job.ResultJSON, "event": events[0].DetailJSON} {
		var got map[string]string
		if err := json.Unmarshal([]byte(stored), &got); err != nil {
			t.Errorf("%s does not parse: %v", name, err)
		} else if !strings.Contains(got["output"], "[REDACTED]") || got["next"] != "kept" {
			t.Errorf("%s: masked=%v next=%q", name, strings.Contains(got["output"], "[REDACTED]"), got["next"])
		}
	}
}

func TestRedactCommandOutputMasksOnlyGeneratedValues(t *testing.T) {
	for _, plain := range []string{
		`API_TOKEN="x"`,
		"token: ${{ secrets.GITHUB_TOKEN }}",
		"Continue with a fresh token: node scripts/deploy.mjs",
		"secret: production-database-credentials",
		"Bearer tokens are described below",
		"commit 0123456789abcdef0123456789abcdef01234567",
		"token: ${{secrets.DEPLOY_TOKEN_V2_PRODUCTION}}",
		"export API_TOKEN=$DEPLOY_TOKEN_V2_PRODUCTION",
		"const token = crypto.randomUUID().slice(0, 8);",
	} {
		if got, masked := RedactCommandOutput(plain); got != plain || masked {
			t.Errorf("ordinary output changed: %q masked=%v", got, masked)
		}
	}
	for _, line := range []string{
		"Authorization: Bearer " + syntheticGenerated,
		"authorization: basic " + syntheticGenerated + "==",
		`API_TOKEN="` + syntheticGenerated + `"`,
		`{\"password\": \"` + syntheticGenerated + `\"}`,
		"https://bucket.example/o?X-Amz-Signature=" + syntheticGenerated + "&ok=1",
		"Authorization: token " + syntheticGenerated,
		"Authorization: Bearer 42|" + syntheticGenerated,
		"BOT_TOKEN=1234567890:" + syntheticGenerated,
		"token=ab1%2F" + syntheticGenerated + "%3D",
		"DB_PASSWORD=Xk9#mQ2$vLp8!nRt4@" + syntheticGenerated,
		"DB_PASSWORD=" + syntheticGenerated + "!tail99",
		"token: \x1b[32m" + syntheticGenerated + "\x1b[0m",
	} {
		got, masked := RedactCommandOutput(line)
		if !masked || strings.Contains(got, syntheticGenerated) || strings.Contains(got, "tail99") || strings.Contains(got, "mQ2") || !strings.Contains(got, "[REDACTED]") {
			t.Errorf("credential-like output kept (masked=%v)", masked)
		}
	}
	if got, _ := RedactCommandOutput("token=[REDACTED]"); got != "token=[REDACTED]" {
		t.Errorf("already redacted output changed: %q", got)
	}
}
