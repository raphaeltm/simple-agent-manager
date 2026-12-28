package mcptoken

import (
	"errors"
	"net/http"
	"testing"
)

func TestClassify(t *testing.T) {
	for _, tt := range []struct {
		status     int
		token      string
		samRefusal bool
		err        error
		want       Outcome
	}{
		{http.StatusOK, "new", false, nil, Rotated},
		{http.StatusOK, "", false, nil, TransientFailure},
		{http.StatusOK, "", false, errors.New("bad json"), TransientFailure},
		{http.StatusBadRequest, "", true, nil, Refused},
		{http.StatusUnauthorized, "", true, nil, Refused},
		{http.StatusForbidden, "", true, nil, Refused},
		{http.StatusNotFound, "", true, nil, Refused},
		{http.StatusGone, "", true, nil, Refused},
		// The same statuses from something that is not SAM are retried.
		{http.StatusBadRequest, "", false, nil, TransientFailure},
		{http.StatusUnauthorized, "", false, nil, TransientFailure},
		{http.StatusForbidden, "", false, nil, TransientFailure},
		{http.StatusNotFound, "", false, nil, TransientFailure},
		{http.StatusGone, "", false, nil, TransientFailure},
		{http.StatusTooManyRequests, "", false, nil, TransientFailure},
		{http.StatusBadGateway, "", false, nil, TransientFailure},
	} {
		if got := Classify(tt.status, tt.token, tt.samRefusal, tt.err); got != tt.want {
			t.Errorf("status %d token %q samRefusal %v: got %v, want %v", tt.status, tt.token, tt.samRefusal, got, tt.want)
		}
	}
}
