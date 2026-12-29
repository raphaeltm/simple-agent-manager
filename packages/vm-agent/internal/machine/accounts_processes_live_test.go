//go:build integration && darwin

package machine

// stubTheKernel leaves the live tests on a Mac with the real processes.
func stubTheKernel() {}
