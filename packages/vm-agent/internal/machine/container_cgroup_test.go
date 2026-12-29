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
		for flag, outer := range map[string]bool{"--cgroupns=private": true, "--default-cgroupns-mode=host": false} {
			count := 0
			for index, arg := range args {
				if arg == flag {
					count++
					if (index < image) != outer {
						t.Errorf("%s is on the wrong side of the helper image", flag)
					}
				}
			}
			want := 0
			if enabled {
				want = 1
			}
			if count != want {
				t.Errorf("SELinux=%t: %s occurs %d times, want %d", enabled, flag, count, want)
			}
		}
	}
}
