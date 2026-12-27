package callbackresponse

import (
	"io"
	"net/http"
	"strings"
	"testing"
)

func answer(status int, contentType, body string) *http.Response {
	header := http.Header{}
	if contentType != "" {
		header.Set("Content-Type", contentType)
	}
	return &http.Response{StatusCode: status, Header: header, Body: io.NopCloser(strings.NewReader(body))}
}

func TestReadAnswerRecognisesOnlySAMRefusals(t *testing.T) {
	const limit = 256
	sam := func(code string) string { return `{"error":"` + code + `","message":"refused"}` }
	for _, tc := range []struct {
		name        string
		status      int
		contentType string
		body        string
		want        bool
	}{
		{"400", http.StatusBadRequest, "application/json", sam("BAD_REQUEST"), true},
		{"401", http.StatusUnauthorized, "application/json", sam("UNAUTHORIZED"), true},
		{"403 with charset", http.StatusForbidden, "application/json; charset=UTF-8", sam("FORBIDDEN"), true},
		{"404", http.StatusNotFound, "application/json", sam("NOT_FOUND"), true},
		{"409 session limit", http.StatusConflict, "application/json", sam(SessionMessageLimitCode), true},
		{"410", http.StatusGone, "application/json", sam("GONE"), true},
		{"body of exactly the limit", http.StatusGone, "application/json",
			`{"error":"GONE","message":"` + strings.Repeat("x", limit-len(`{"error":"GONE","message":""}`)) + `"}`, true},

		{"HTML page", http.StatusForbidden, "text/html", "<html>challenge</html>", false},
		{"SAM body as text/html", http.StatusForbidden, "text/html", sam("FORBIDDEN"), false},
		{"no content type", http.StatusUnauthorized, "", sam("UNAUTHORIZED"), false},
		{"empty body", http.StatusUnauthorized, "application/json", "", false},
		{"unrelated JSON", http.StatusForbidden, "application/json", `{"error":"edge_policy","message":"blocked"}`, false},
		{"code without message", http.StatusForbidden, "application/json", `{"error":"FORBIDDEN"}`, false},
		{"blank message", http.StatusForbidden, "application/json", `{"error":"FORBIDDEN","message":"  "}`, false},
		{"code of another status", http.StatusBadRequest, "application/json", sam("FORBIDDEN"), false},
		{"409 conflict is not a refusal", http.StatusConflict, "application/json", sam("CONFLICT"), false},
		{"422", http.StatusUnprocessableEntity, "application/json", sam("BAD_REQUEST"), false},
		{"429", http.StatusTooManyRequests, "application/json", sam("TOO_MANY_REQUESTS"), false},
		{"503", http.StatusServiceUnavailable, "application/json", sam("SERVICE_UNAVAILABLE"), false},
		{"SAM prefix of a longer body", http.StatusUnauthorized, "application/json",
			sam("UNAUTHORIZED") + strings.Repeat(" ", limit) + "suffix", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := ReadAnswer(answer(tc.status, tc.contentType, tc.body), limit)
			if err != nil {
				t.Fatal(err)
			}
			if got.SAMRefusal != tc.want {
				t.Fatalf("SAMRefusal = %v, want %v", got.SAMRefusal, tc.want)
			}
			if len(got.Body) > limit {
				t.Fatalf("body length %d exceeds the limit %d", len(got.Body), limit)
			}
		})
	}
}

// IsSAMRejection decides whether a node's identity was rejected, and its
// callers pass any status of 300 or more. ReadAnswer's wider set (400 and the
// session limit) must not leak into it (rule 67).
func TestIsSAMRejectionIsNotWidenedByRequestRefusals(t *testing.T) {
	for _, tc := range []struct {
		status int
		code   string
	}{
		{http.StatusBadRequest, "BAD_REQUEST"},
		{http.StatusConflict, SessionMessageLimitCode},
	} {
		body := `{"error":"` + tc.code + `","message":"refused"}`
		if IsSAMRejection(answer(tc.status, "application/json", body), body) {
			t.Errorf("IsSAMRejection(%d %s) = true, want false", tc.status, tc.code)
		}
		read, err := ReadAnswer(answer(tc.status, "application/json", body), 1024)
		if err != nil || !read.SAMRefusal {
			t.Errorf("ReadAnswer(%d %s) did not recognise SAM's refusal: %v", tc.status, tc.code, err)
		}
	}
	body := `{"error":"GONE","message":"gone"}`
	if !IsSAMRejection(answer(http.StatusGone, "application/json", body), body) {
		t.Error("IsSAMRejection no longer recognises SAM's 410")
	}
}
