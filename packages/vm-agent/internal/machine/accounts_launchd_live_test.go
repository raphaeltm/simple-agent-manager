//go:build integration && darwin

package machine

import (
	"context"
	"os"
	"strconv"
	"testing"
	"time"
)

// TestLaunchdsListOfTurnedOffJobsOnARealMac reads launchd's list of turned-off jobs the way the clear
// does, through the real launchctl and hostOutput, and only reads: it turns nothing off or on. A
// parser written from launchctl's printed bytes once held every number, because hostOutput hands
// the list on without the white space around it.
//
//	GOOS=darwin GOARCH=arm64 go test -tags integration -c -o mac.test ./internal/machine
//	./mac.test -test.run "^TestLaunchdsListOfTurnedOffJobsOnARealMac$" -test.v
func TestLaunchdsListOfTurnedOffJobsOnARealMac(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	id := strconv.Itoa(os.Getuid())
	off, asked, err := turnedOff(ctx, id)
	if err != nil {
		t.Fatalf("the list of user %s cannot be read: %v", id, err)
	}
	if !asked {
		t.Skipf("user %s has no launchd record, so launchd was not asked and its list not read; run it as a user that has one", id)
	}
	t.Logf("user %s has %d jobs turned off", id, len(off))
}
