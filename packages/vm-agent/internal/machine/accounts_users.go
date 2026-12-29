package machine

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
)

// dsclPath is macOS's tool for its users and groups.
const dsclPath = "/usr/bin/dscl"

// dscl changes the users and groups of this Mac; tests replace it.
var dscl = func(ctx context.Context, args ...string) error {
	return command(ctx, dsclPath, append([]string{"."}, args...)...)
}

// record reads what macOS knows of a user or group. One that does not exist has no values.
func record(ctx context.Context, path string, keys ...string) map[string]string {
	out, _ := output(ctx, dsclPath, append([]string{".", "-read", path}, keys...)...)
	values := map[string]string{}
	for line := range strings.Lines(out) {
		if key, value, ok := strings.Cut(strings.TrimPrefix(line, "dsAttrTypeNative:"), ": "); ok {
			values[key] = strings.TrimSpace(value)
		}
	}
	return values
}

// createAccount makes the hidden user, or completes what is left of an earlier attempt.
func (a accountLauncher) createAccount(ctx context.Context, number int, home string) error {
	id, user, group := strconv.Itoa(firstUserID+number), "/Users/"+accountName(number), "/Groups/"+accountName(number)
	fixed := [][2]string{
		// macOS names the user's folder in /var/folders after this id, so a number keeps one folder
		// there. Only a new user can get an id of our choice, so it comes first.
		{"GeneratedUID", fmt.Sprintf("53414D00-0000-4000-8000-%012X", number)},
		{"UniqueID", id}, {"NFSHomeDirectory", home},
	}
	has := record(ctx, user, "GeneratedUID", "UniqueID", "NFSHomeDirectory")
	for _, value := range fixed {
		if was := has[value[0]]; was != "" && was != value[1] { // SAM was installed elsewhere before
			if err := dscl(ctx, "-delete", user); err != nil {
				return err
			}
			has = nil
			break
		}
	}
	for _, value := range fixed {
		// Not even the same value may be written again.
		if has[value[0]] == "" {
			if err := dscl(ctx, "-create", user, value[0], value[1]); err != nil {
				return err
			}
		}
	}
	for _, record := range [][]string{
		{group}, {group, "PrimaryGroupID", id}, {group, "Password", "*"},
		{user, "PrimaryGroupID", id}, {user, "IsHidden", "1"},
		// Nobody signs in as this user, whatever the workspace writes into its home.
		{user, "Password", "*"}, {user, "UserShell", "/usr/bin/false"},
	} {
		if err := dscl(ctx, append([]string{"-create"}, record...)...); err != nil {
			return err
		}
	}
	// Neither may it leave a job for cron or at, which would run after the chat ended.
	return denySchedules(number)
}

func (accountLauncher) deleteAccount(ctx context.Context, number int) error {
	var failed error
	for _, kind := range []string{"/Users", "/Groups"} {
		names, err := output(ctx, dsclPath, ".", "-list", kind)
		if err != nil {
			failed = errors.Join(failed, err)
		} else if slices.Contains(strings.Fields(names), accountName(number)) {
			failed = errors.Join(failed, dscl(ctx, "-delete", kind+"/"+accountName(number)))
		}
	}
	return failed
}
