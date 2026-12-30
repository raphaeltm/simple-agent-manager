//go:build !darwin && !linux

package peercred

func peerUser(int) (int, error) { return 0, ErrUnsupported }
