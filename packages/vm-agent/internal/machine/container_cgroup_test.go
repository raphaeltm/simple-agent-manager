package machine

import (
	"slices"
	"testing"
)

func TestSELinuxNestedDockerReusesOnlyItsPrivateHelperCgroup(t *testing.T) {
	for _, enabled := range []bool{false, true} {
		c := containerLauncher{layout: Layout{Root: "/opt/sam"}, selinux: enabled}
		args := c.innerArgs(testSpec(c.layout), "")
		image := slices.Index(args, innerDockerImage)
		if image < 0 {
			t.Fatal("rootless Docker image missing")
		}
		want := 0
		if enabled {
			want = 1
		}
		assertCgroupArgument(t, args, image, "--cgroupns=private", true, want)
		assertCgroupArgument(t, args, image, "--default-cgroupns-mode=host", false, want)
	}
}

func assertCgroupArgument(t *testing.T, args []string, image int, flag string, outer bool, want int) {
	t.Helper()
	count := 0
	for index, arg := range args {
		if arg != flag {
			continue
		}
		count++
		if (index < image) != outer {
			t.Errorf("%s is on the wrong side of the helper image", flag)
		}
	}
	if count != want {
		t.Errorf("%s occurs %d times, want %d", flag, count, want)
	}
}
