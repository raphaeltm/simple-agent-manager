package auth

import (
	"strings"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

// Go's base64 decoder ignores CR/LF. Exercise the SAM entry point so a JWT
// parser upgrade cannot silently reintroduce acceptance of non-compact tokens.
func TestJWTValidatorRejectsLineBreaksInEverySegment(t *testing.T) {
	validator, key := testJWKS(t, "node-1")
	signed := signToken(t, key, Claims{
		RegisteredClaims: jwt.RegisteredClaims{
			Issuer: "test-issuer", Audience: jwt.ClaimStrings{"test-audience"},
			ExpiresAt: jwt.NewNumericDate(time.Now().Add(time.Hour)),
		},
		Node: "node-1", Workspace: "workspace-1",
	})
	if _, err := validator.Validate(signed); err != nil {
		t.Fatalf("valid compact token rejected: %v", err)
	}
	for segment, name := range []string{"header", "payload", "signature"} {
		for _, newline := range []struct{ name, value string }{
			{"CR", "\r"}, {"LF", "\n"}, {"CRLF", "\r\n"},
		} {
			t.Run(name+"/"+newline.name, func(t *testing.T) {
				parts := strings.Split(signed, ".")
				parts[segment] = parts[segment][:2] + newline.value + parts[segment][2:]
				if _, err := validator.Validate(strings.Join(parts, ".")); err == nil {
					t.Fatal("accepted token containing a line break")
				}
			})
		}
	}
}

func TestJWTValidatorClaimTypeCompatibility(t *testing.T) {
	validator, key := testJWKS(t, "node-1")
	for _, tc := range []struct {
		name  string
		exp   any
		aud   any
		valid bool
	}{
		{"normal array audience", time.Now().Add(time.Hour).Unix(), []string{"test-audience"}, true},
		{"normal string audience", time.Now().Add(time.Hour).Unix(), "test-audience", true},
		{"epoch expiration", 0, "test-audience", false},
		{"numeric audience", time.Now().Add(time.Hour).Unix(), 123, false},
		{"object audience", time.Now().Add(time.Hour).Unix(), map[string]string{"aud": "test-audience"}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			// Sign arbitrary JSON like an external issuer; SAM decodes into its
			// production typed Claims, rather than validating MapClaims here.
			token := jwt.NewWithClaims(jwt.SigningMethodRS256, jwt.MapClaims{
				"iss": "test-issuer", "aud": tc.aud, "exp": tc.exp,
				"node": "node-1", "workspace": "workspace-1",
			})
			token.Header["kid"] = "test-key-1"
			signed, err := token.SignedString(key)
			if err != nil {
				t.Fatal(err)
			}
			_, err = validator.Validate(signed)
			if (err == nil) != tc.valid {
				t.Fatalf("valid=%v, validation error=%v", tc.valid, err)
			}
		})
	}
}
