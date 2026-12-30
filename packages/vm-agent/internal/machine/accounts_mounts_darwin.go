//go:build darwin

package machine

import "golang.org/x/sys/unix"

// mountsOf asks the kernel which file systems the user mounted, and where from. It reads no text a
// chat could shape: mount prints mount points as they are named, newlines included.
func mountsOf(uid int) ([]mounted, error) {
	for size := 64; ; size *= 2 {
		all := make([]unix.Statfs_t, size)
		n, err := unix.Getfsstat(all, unix.MNT_NOWAIT)
		if err != nil {
			return nil, err
		}
		if n == size {
			continue // there may be more
		}
		var mine []mounted
		for _, fs := range all[:n] {
			if int(fs.Owner) == uid {
				mine = append(mine, mounted{point: unix.ByteSliceToString(fs.Mntonname[:]), from: unix.ByteSliceToString(fs.Mntfromname[:])})
			}
		}
		return mine, nil
	}
}
