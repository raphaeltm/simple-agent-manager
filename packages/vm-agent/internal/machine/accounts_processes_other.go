//go:build !darwin

package machine

import "errors"

var errNotAMac = errors.New("the processes of a user are only listed on a Mac")

// processesOf, endProcessOf and usersOfProcesses are only for a Mac; tests replace them.
func processesOf(int) ([]process, error) { return nil, errNotAMac }

func endProcessOf(int, process) error { return errNotAMac }

func usersOfProcesses() ([]int, error) { return nil, errNotAMac }
