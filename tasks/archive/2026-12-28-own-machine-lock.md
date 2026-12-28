# A lock that a person's own machine checks itself

Follow-up to `2026-12-28-own-machine-tool-updates.md` (PR #3324). Idea `01MAWZ2T1QXDW3FWGPSABBB6XE`.

## Problem

The button that updates Docker on a person's own machine runs as root there. SAM checks who may press it
(owner, second factor, waiting time). The machine only checks that the request came from SAM. Someone who gets
past SAM's checks, for example by changing data in SAM, could start an update.

## Decision

An optional lock per machine. The machine keeps public keys of passkeys and wants a signature from one of them
before it takes a request. Prior art: device-bound approvals such as SSH's `sk-` keys with a verified user.

- The signature covers the machine's ID, the tool and a value from the machine that counts once.
- SAM must not be able to add a passkey. `machine lock` therefore shows a random code in the machine's terminal,
  and the page signs the new passkey with it. The code never goes to SAM.
- Only root on the machine takes the lock off. A lock that cannot be read stays shut.
- Off by default, and nothing changes for machines without one or with an earlier release.
- Not covered: whoever runs the installation. They serve the page and the service's updates. The docs and the
  page say so.

## Checklist

- [x] Machine: `machine lock`, `machine unlock`, check before an update starts, report to SAM (`lock.go`, `lock_setup.go`)
- [x] SAM: store and show the report, carry a new passkey and the signature (`machine-lock.ts`, migration 0285)
- [x] SAM refuses early what the machine would refuse, and only the owner in a browser may answer a set-up
- [x] Page: state of the lock, adding a passkey, signing an update, an unreadable lock
- [x] A wrong or old code shows before a passkey is made that would open nothing
- [x] The new passkey has its own user, so it does not replace the one for signing in to SAM
- [x] Page and machine agree on code, signature text and set-up ID (same fixed values in both test suites)
- [x] Docs: own machines, security, API, admin settings, two-factor
- [x] Live run on staging with a real machine

## Acceptance criteria

- [x] With a lock, an update without a signature never starts (`lock_test.go`, `machine-lock.test.ts`)
- [x] A signature for another machine, tool, site or an earlier value is refused (`lock_test.go`)
- [x] A passkey that was not signed with the code is refused by the machine (`lock_test.go`)
- [x] A real browser's passkey makes a signature that verifies (`own-machines-audit.spec.ts`, "its lock")
- [x] A machine without a lock updates as before (`machine-tool-updates.test.ts`, `machine-tools.test.tsx`)
- [x] The whole path works on staging (lock, a refused update without the passkey, an update with it)

## Notes

- These guards were removed once and a test failed each time. Go: origin, type, site, person verified, signature,
  code, nonce, empty lock, one at a time, read again after the wait, five passkeys, same passkey, root, a version
  that does not know the lock. API: code, expiry, first answer, needs a signature, unreadable lock, origin. The
  owner is checked twice in one statement, so removing one of the two changes nothing.
- Second round, on the machine, each removed once too: a later version's lock is still read, an older version may
  not come back once there is a lock, and a new lock is refused while an older version could.
- Review findings, all fixed: a sign-in prompt could have collected a lock signature, a closed prompt showed the
  library's English, the dialog could wait forever, an older version of the service would have ignored the lock,
  SAM showed the set-up ID itself, and a full disk looked like a broken lock.
- The set-up reuses `machines.joinCodeMinutes` and the existing rate limits.
