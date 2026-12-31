//go:build !linux

package chatengine

import (
	"errors"
	"syscall"
)

var errLinuxOnly = errors.New("only an own Linux machine runs Docker for each chat")

func Enter([]string) error          { return errLinuxOnly }
func Daemon(string, []string) error { return errLinuxOnly }

func endsWithParent() *syscall.SysProcAttr { return nil }
