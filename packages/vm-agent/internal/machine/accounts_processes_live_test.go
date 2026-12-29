//go:build integration && darwin

package machine

import (
	"flag"
	"fmt"
	"os"
	"regexp"
)

// liveRun is the only -test.run the live build takes: one test, named in full.
var liveRun = regexp.MustCompile(`^\^Test[A-Za-z0-9_]+\$$`)

// stubTheKernel leaves the live tests on a Mac with the real processes, janitor and places. Every
// other test of the package would then run against this Mac as well, so it refuses to start unless
// one test is named in full: -test.run "^TestName$".
func stubTheKernel() func() {
	flag.Parse()
	run := ""
	if f := flag.Lookup("test.run"); f != nil {
		run = f.Value.String()
	}
	if !liveRun.MatchString(run) {
		fmt.Fprintln(os.Stderr, `the live tests run against this Mac's processes and accounts: name one test, -test.run "^TestName$"`)
		os.Exit(2)
	}
	return func() {}
}
