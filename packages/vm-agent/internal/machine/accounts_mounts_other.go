//go:build !darwin

package machine

import "errors"

// mountsOf is only for a Mac; tests replace listMounts.
func mountsOf(int) ([]mounted, error) {
	return nil, errors.New("the mounts of a user are only listed on a Mac")
}
