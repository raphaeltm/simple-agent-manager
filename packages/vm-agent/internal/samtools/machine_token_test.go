package samtools

import (
	"net/http"
	"testing"
)

// The slot's agent hands a credential over again only when the answer could change: a 5xx (the
// machine could not check the credential, or could not write its record) is retried; a refusal of the
// credential itself, or of the request, is not.
func TestMachineTokenRefusalFinal(t *testing.T) {
	for status, final := range map[int]bool{
		http.StatusBadRequest:            true,
		http.StatusUnauthorized:          true,
		http.StatusForbidden:             true,
		http.StatusNotFound:              true,
		http.StatusConflict:              true,
		http.StatusRequestEntityTooLarge: true,
		http.StatusInternalServerError:   false,
		http.StatusBadGateway:            false,
		http.StatusServiceUnavailable:    false,
	} {
		if got := (&MachineTokenRefusal{Status: status}).Final(); got != final {
			t.Errorf("status %d: Final() = %v, want %v", status, got, final)
		}
	}
}
