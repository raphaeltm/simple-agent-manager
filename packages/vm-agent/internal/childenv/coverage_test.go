package childenv

import (
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// Every process the VM agent starts from its own environment must get it through
// this package, so a new call site cannot quietly hand children the agent's
// control-plane credentials. This scans the module's non-test Go files for a
// direct os.Environ() call (or a syscall.Environ() equivalent) outside this
// package.
func TestNoProductionCodeReadsTheRawProcessEnvironment(t *testing.T) {
	root := filepath.Join("..", "..")
	raw := regexp.MustCompile(`\b(os|syscall)\.Environ\(\)`)
	scanned := 0
	var offenders []string
	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			name := d.Name()
			if name == "vendor" || name == "testdata" || (strings.HasPrefix(name, ".") && path != root) {
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return nil
		}
		if strings.Contains(filepath.ToSlash(path), "/internal/childenv/") {
			return nil
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		scanned++
		for i, line := range strings.Split(string(data), "\n") {
			if trimmed := strings.TrimSpace(line); strings.HasPrefix(trimmed, "//") {
				continue
			}
			if raw.MatchString(line) {
				offenders = append(offenders, path+":"+itoa(i+1))
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if scanned < 200 {
		t.Fatalf("scanned only %d files; the walk is not covering the module", scanned)
	}
	if len(offenders) > 0 {
		t.Fatalf("use childenv.Environ() instead of the raw process environment at:\n%s", strings.Join(offenders, "\n"))
	}
}
