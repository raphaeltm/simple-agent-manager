# Staging installations: reuse a recent container image when only outside packages changed

## Problem

PR #3265 makes the installer engine reuse an unchanged container image. Its key includes the versions
of outside packages (apt, npm, PyPI, fetched URLs), so an image is rebuilt whenever one of them moves.
In the Actions history 25 of 36 deploys with unchanged SAM sources rebuilt for that reason alone. An
image step takes about 10 minutes. Raphaël approved a bounded exception for staging on 2026-12-26.

## Research findings

- `composeImageKey()` (`scripts/deploy/container-image-inputs.ts`) hashes own inputs and outside
  versions together. A second key over the own inputs is needed; the strict key must not change.
- `resolveContainerImage()` (`scripts/deploy/container-image-reuse.ts`) is shared with the Actions
  deploy, so the exception must be an optional dependency that only the engine passes.
- Receipts (`imageReceipts`, `scripts/deploy/installer-engine-cache.ts`) are authenticated build-cache
  entries holding only a digest, so they cannot carry an age.
- `stagingMode` is already validated in the engine config and refused for legacy CI
  (`scripts/deploy/installer-engine-contract.ts`). A resumed job keeps the mode it was requested under.

## Checklist

- [x] Own-inputs key; the strict key is byte-for-byte unchanged
- [x] Authenticated receipt with strict tag, digest and build time, cleared before every build and written after it, in either mode
- [x] Relaxed match after a strict miss, staging mode only, under a configurable 24-hour default
- [x] Decision output names the relaxed rule and the image's age
- [x] Engine tests, including the staging condition proven by removing it
- [x] Docs: installer README, self-hosting, security, staging mode guide; backlog task if it changes

## Acceptance criteria

- [x] Staging mode, only an outside package moved, image 23 hours old: no build, push or rollout
- [x] 24 hours or older: rebuilt; repeated reuse does not extend the age
- [x] Not in staging mode: rebuilt. Turning staging mode off returns to the strict rule
- [x] Own input changed in staging mode: rebuilt
- [x] Planted or changed digest, tampered or missing receipt, unknown or future build time, failed
      rollout: rebuilt
- [x] Receipts written before this change are harmless
- [x] A newer build of the same own inputs replaces the recorded image, in either mode (found in review)

## Accepted limits

Both are staging only and end when the recorded image is 24 hours old. Closing them needs another
stored record per repository.

- A deploy that cannot fingerprint the inputs leaves the record, so the next one can return to it.
- An image whose rollout failed can be reused after a deploy with different own inputs succeeded.
  The strict match already behaves this way when outside packages have not moved.

## Left for merge approval

Staging deploy and its video, and CodeRabbit: the PR is a draft by instruction.
