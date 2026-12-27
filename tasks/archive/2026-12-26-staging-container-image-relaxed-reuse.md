# Staging installations: reuse a recent container image when only outside packages changed

## Problem

PR #3286 makes a deploy reuse an unchanged container image. Its key includes the versions of outside
packages (apt, npm, PyPI, fetched URLs), so the sandbox and VM-agent images are built in full whenever
one of them moves. In the earlier Actions history 25 of 36 deploys with unchanged SAM sources rebuilt
for that reason alone. Raphaël approved a bounded exception for staging on 2026-12-26.

This replaces the first version of this PR, which was built on PR #3265. #3286 merged instead, and its
design is the one extended here.

## Research findings

- `composeImageKey()` (`scripts/deploy/container-image-inputs.ts`) hashes own inputs and outside versions
  together. The exception needs a second key over the own inputs; the strict key must not change.
- `resolveContainerImage()` (`scripts/deploy/container-image-reuse.ts`) also runs in the Actions deploy,
  so the exception must be an optional dependency that only the engine turns on.
- Records (`scripts/deploy/container-image-records.ts`) hold a signed digest and no time. A record with
  a time gets a name and a signature of its own, so records of #3286 stay readable in both directions.
- `stagingMode` is validated in the engine config and refused for legacy CI
  (`scripts/deploy/installer-engine-contract.ts`). A resumed job keeps the mode it was requested under.

## Checklist

- [x] Own-inputs names; the strict names, keys and records are unchanged
- [x] Signed records with the time the full build started, read and written in staging mode only
- [x] Match after a strict miss, under a 24-hour limit that a deploy can shorten and not raise
- [x] Append to a recent full build; the append is never recorded as current and keeps the build's time
- [x] The stored outcome names the exception and the image's age
- [x] Tests through the real engine; every guard removed once to see its test fail
- [x] Docs: installer README, self-hosting guide, installer guide. The security page does not describe
      image reuse, so nothing there changed

Added after local review:

- [x] Full builds in staging mode ignore Docker's layer cache, so the recorded time is that of the packages
- [x] A strict append takes the build time only from the record of its own base (test was missing)
- [x] A strict append still works when that record cannot be read
- [x] Docs: published images follow their release; when an earlier recorded image can return

Added after CodeRabbit:

- [x] A full build first discards the image's earlier dated records, both the image and its layers, so a
      failed image does not return when only the record of its replacement could not be written
- [x] The age is measured after the record is read
- [x] Installer guide: published images follow their release in staging mode too

## Acceptance criteria

All in `scripts/deploy/installer-engine-staging-images.test.ts`.

- [x] 23 hours after the full build, only outside packages moved: no build, push or rollout
- [x] At 24 hours: full build, however often the image was reused or appended to
- [x] Not in staging mode: full build, also with the switch set in the builder's environment
- [x] Own file or Dockerfile changed: full build
- [x] Record missing, tampered, of another image, undated or dated in the future: full build
- [x] Records of #3286 keep matching strictly and never match the exception
- [x] Failed rollout, or an image the registry lost: full build

## Accepted limits

All are staging only and end 24 hours after the recorded build started.

- A deploy outside staging mode, or one where a doubt leaves the image to Wrangler before the full build,
  does not touch these records. Staging mode can then return to the image recorded before it. A full
  build that fails, or whose push fails, has already discarded them, so the next deploy builds in full.
- The discard is best effort, as every record write is. If the state bucket refuses both the discard and
  the record of the replacement, the earlier image can be reused, also when its rollout had failed.
- An image whose rollout failed can be reused after a deploy with other own inputs succeeded. The
  strict match already behaves this way.

## Staging, review and merge

The staging deploys, their video and the review outcomes are in PR #3287.
