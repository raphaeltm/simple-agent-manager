package messagereport

import (
	"encoding/json"
	"net/http"

	"github.com/workspace/vm-agent/internal/callbackresponse"
)

// samRefusalCodes are the codes SAM's /messages route pairs with each refusal
// status (worker-core errors factory; the session limit has its own code).
var samRefusalCodes = map[int]string{
	http.StatusBadRequest:   "BAD_REQUEST",
	http.StatusUnauthorized: "UNAUTHORIZED",
	http.StatusForbidden:    "FORBIDDEN",
	http.StatusNotFound:     "NOT_FOUND",
	http.StatusConflict:     callbackresponse.SessionMessageLimitCode,
	http.StatusGone:         "GONE",
}

// writeSAMRefusal answers the way SAM's API does when it refuses a request:
// application/json, the code SAM uses for the status, and a message.
func writeSAMRefusal(w http.ResponseWriter, status int, message string) {
	code, ok := samRefusalCodes[status]
	if !ok {
		panic("writeSAMRefusal: no SAM refusal code for this status")
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]string{"error": code, "message": message})
}
