//go:build !darwin

package machine

import "errors"

var errNotAMac = errors.New("the processes of a user are only listed on a Mac")

// The kernel is only asked on a Mac; tests replace userProcesses, endProcess and processUsers.
func readProcesses() ([]processInfo, error) { return nil, errNotAMac }

func readProcess(int) (processInfo, error) { return processInfo{}, errNotAMac }

func killProcess(int) error { return errNotAMac }
