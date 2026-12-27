package callbackresponse

import (
	"encoding/json"
	"mime"
	"net/http"
	"strings"
)

// Match the existing SAM AppError JSON contract (worker-core/src/errors.ts).
// A status alone is not evidence of revocation: intermediaries also return 403.
// TLS authenticates the endpoint; this recognizes SAM's application response,
// not a signature and not a rule based on Cloudflare-specific page text.
func IsSAMRejection(resp *http.Response, body string) bool {
	expected := map[int]string{http.StatusUnauthorized: "UNAUTHORIZED", http.StatusForbidden: "FORBIDDEN", http.StatusNotFound: "NOT_FOUND", http.StatusGone: "GONE"}[resp.StatusCode]
	if expected == "" {
		return false
	}
	mediaType, _, err := mime.ParseMediaType(resp.Header.Get("Content-Type"))
	if err != nil || mediaType != "application/json" {
		return false
	}
	var rejection struct {
		Error   string `json:"error"`
		Message string `json:"message"`
	}
	return json.Unmarshal([]byte(body), &rejection) == nil && rejection.Error == expected && strings.TrimSpace(rejection.Message) != ""
}
