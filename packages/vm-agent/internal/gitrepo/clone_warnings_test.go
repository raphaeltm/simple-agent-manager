package gitrepo

import "testing"

func TestCloneWarnings(t *testing.T) {
	cases := []struct {
		name   string
		output string
		want   string
	}{
		{name: "no warnings", output: "Cloning into '/workspaces/repo'...\ndone.", want: ""},
		{
			name:   "filter ignored warning surfaces",
			output: "Cloning into '/workspaces/repo'...\nwarning: filtering not recognized by server, ignoring\ndone.",
			want:   "warning: filtering not recognized by server, ignoring",
		},
		{
			name:   "multiple warnings joined",
			output: "warning: one\nprogress line\nWarning: two",
			want:   "warning: one; Warning: two",
		},
		{name: "empty output", output: "", want: ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := CloneWarnings(tc.output); got != tc.want {
				t.Fatalf("CloneWarnings(%q) = %q, want %q", tc.output, got, tc.want)
			}
		})
	}
}

func TestCloneWarningsBounded(t *testing.T) {
	long := "warning: " + string(make([]byte, 4096))
	if got := CloneWarnings(long); len(got) > 1024 {
		t.Fatalf("warnings length = %d, want <= 1024", len(got))
	}
}
