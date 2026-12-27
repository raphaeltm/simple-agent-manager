package server

import (
	"net/http"
	"strings"
)

// controlPlaneAnswer is one answer a stand-in control plane gives. Tests use
// two families of them in pairs: answers from something in front of SAM, which
// must be retried, and SAM's own refusals, which must keep their scoped stop.
type controlPlaneAnswer struct {
	name        string
	status      int
	contentType string
	body        string
}

func (a controlPlaneAnswer) write(w http.ResponseWriter) {
	if a.contentType != "" {
		w.Header().Set("Content-Type", a.contentType)
	}
	w.WriteHeader(a.status)
	_, _ = w.Write([]byte(a.body))
}

// intermediaryAnswers are refusal-looking answers SAM never gives. limit is the
// response read limit of the loop under test; the oversized case starts with a
// valid SAM refusal and continues past it.
func intermediaryAnswers(limit int) []controlPlaneAnswer {
	samPrefix := `{"error":"UNAUTHORIZED","message":"Invalid or expired callback token"}`
	return []controlPlaneAnswer{
		{"HTML 403", http.StatusForbidden, "text/html; charset=utf-8", "<html>browser verification</html>"},
		{"unrelated JSON 403", http.StatusForbidden, "application/json", `{"error":"edge_policy","message":"blocked"}`},
		{"empty 401", http.StatusUnauthorized, "", ""},
		{"SAM code without message", http.StatusForbidden, "application/json", `{"error":"FORBIDDEN"}`},
		{"SAM body as text/html", http.StatusUnauthorized, "text/html", samPrefix},
		{"code of another status", http.StatusBadRequest, "application/json", `{"error":"FORBIDDEN","message":"x"}`},
		{"oversized valid prefix", http.StatusUnauthorized, "application/json", samPrefix + strings.Repeat(" ", limit) + "suffix"},
	}
}

// samRefusals are SAM's own refusals as its errors factory renders them.
func samRefusals() []controlPlaneAnswer {
	return []controlPlaneAnswer{
		{"SAM 400", http.StatusBadRequest, "application/json", `{"error":"BAD_REQUEST","message":"Invalid request body"}`},
		{"SAM 401", http.StatusUnauthorized, "application/json", `{"error":"UNAUTHORIZED","message":"Invalid or expired callback token"}`},
		{"SAM 403", http.StatusForbidden, "application/json; charset=UTF-8", `{"error":"FORBIDDEN","message":"Workspace is not hosted on this node"}`},
		{"SAM 404", http.StatusNotFound, "application/json", `{"error":"NOT_FOUND","message":"Workspace not found"}`},
		{"SAM 410", http.StatusGone, "application/json", `{"error":"GONE","message":"Workspace is deleted; callback resource is gone"}`},
	}
}
