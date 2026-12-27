package auth

import (
	"fmt"
	"time"
)

// ValidateNodeCallbackToken is for credentials delivered over the authenticated
// management channel. It never authorizes management using the callback token.
func (v *JWTValidator) ValidateNodeCallbackToken(token string) (*Claims, error) {
	claims, err := v.parse(token)
	if err != nil {
		return nil, err
	}
	if err := validateAudience(claims, workspaceCallbackAudience); err != nil {
		return nil, err
	}
	if claims.ExpiresAt == nil || claims.IssuedAt == nil {
		return nil, fmt.Errorf("callback lifetime is required")
	}
	if claims.IssuedAt.Time.After(time.Now()) {
		return nil, fmt.Errorf("callback issued-at is in the future")
	}
	if claims.Type != "callback" || claims.Scope != "node" {
		return nil, fmt.Errorf("node callback type and scope required")
	}
	if claims.Workspace != v.nodeID || claims.Subject != v.nodeID {
		return nil, fmt.Errorf("callback identity does not match this node")
	}
	return claims, nil
}
