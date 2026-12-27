package callbackresponse

import (
	"encoding/json"
	"io"
	"mime"
	"net/http"
	"strings"
)

// Codes that SAM's errors factory (worker-core/src/errors.ts) pairs with each
// refusal status. A status alone is not evidence of who answered: intermediaries
// also return 400, 401 and 403 pages.
var (
	// nodeIdentityRejections are the answers that may stop every callback of a
	// node (IsSAMRejection).
	nodeIdentityRejections = map[int]string{
		http.StatusUnauthorized: "UNAUTHORIZED",
		http.StatusForbidden:    "FORBIDDEN",
		http.StatusNotFound:     "NOT_FOUND",
		http.StatusGone:         "GONE",
	}
	// requestRefusals add 400 (SAM saying this request can never succeed as
	// sent) and the chat session message limit (409, its own code). They are
	// not node-identity verdicts, so IsSAMRejection keeps its narrower set.
	requestRefusals = map[int]string{
		http.StatusBadRequest:   "BAD_REQUEST",
		http.StatusUnauthorized: "UNAUTHORIZED",
		http.StatusForbidden:    "FORBIDDEN",
		http.StatusNotFound:     "NOT_FOUND",
		http.StatusConflict:     SessionMessageLimitCode,
		http.StatusGone:         "GONE",
	}
)

// SessionMessageLimitCode is the code SAM's /messages route answers with (409)
// when a chat session can take no more messages
// (apps/api/src/routes/workspaces/runtime-message-helpers.ts).
const SessionMessageLimitCode = "SESSION_MESSAGE_LIMIT_EXCEEDED"

// IsSAMRejection reports whether SAM itself rejected a node-identity callback:
// 401/403/404/410 carrying SAM's AppError JSON. TLS authenticates the endpoint;
// this recognizes SAM's application response, not a signature and not a rule
// based on Cloudflare-specific page text.
func IsSAMRejection(resp *http.Response, body string) bool {
	return isSAMAppError(resp, body, nodeIdentityRejections)
}

// Answer is a control-plane answer read with a bound.
type Answer struct {
	// Body holds at most the limit passed to ReadAnswer.
	Body []byte
	// SAMRefusal is true only when SAM refused the request: 400, 401, 403, 404,
	// 409 (session message limit) or 410 with SAM's AppError JSON and the code
	// SAM uses for that status. It
	// is never true for a body longer than the limit, so a SAM-shaped prefix of
	// a longer page is not taken as SAM's.
	SAMRefusal bool
}

// ReadAnswer reads resp's body up to limit bytes and says whether SAM refused
// the request. A refusal decision (credential rejected, resource gone, request
// can never succeed) must rest on SAMRefusal; any other 4xx is an answer from
// something that is not SAM and is retried like a transient failure.
func ReadAnswer(resp *http.Response, limit int) (Answer, error) {
	if limit < 0 {
		limit = 0
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, int64(limit)+1))
	complete := len(body) <= limit
	if !complete {
		body = body[:limit]
	}
	answer := Answer{Body: body}
	if err != nil {
		return answer, err
	}
	answer.SAMRefusal = complete && isSAMAppError(resp, string(body), requestRefusals)
	return answer, nil
}

// isSAMAppError matches SAM's AppError JSON contract: application/json, and an
// "error" equal to the code SAM uses for the status plus a non-empty "message".
func isSAMAppError(resp *http.Response, body string, codes map[int]string) bool {
	expected := codes[resp.StatusCode]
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
