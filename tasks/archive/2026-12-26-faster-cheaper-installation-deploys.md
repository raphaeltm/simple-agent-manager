# Faster, cheaper installation deploys

## Problem

Every deploy through an installation service (both staging installations, production, self-hosted updates) runs about 15 minutes in a `standard-4` Cloudflare container and costs about 4.7 cents. Most of that time rebuilds things that did not change. Moving staging deploys from free GitHub runners to these services on 2026-12-20 made that visible on the Cloudflare bill.

Raphaël approved items 1 to 5 of idea `01MAQE6C8W2K1NRP7F65Y0ZPYW` on 2026-12-26. TypeScript 7 is separate work.

## Research findings

Measured on staging2 on 2026-12-25 with an experiment branch, each case once. Machine speed varied by about 40%.

| Case                                     | Time         | Cost                       |
| ---------------------------------------- | ------------ | -------------------------- |
| Current main (4 deploys)                 | 878 to 938 s | 4.7 cents (one metered)    |
| Only the agent binary changed            | 483 s        | 2.2 cents                  |
| Only the agent changed, one-step rollout | 459 s        | 2.5 cents (slow machine)   |
| Nothing changed                          | 261 s        | about 1.3 cents (estimate) |

1. `container-image-reuse.ts` already reuses unchanged images, but only `deploy-reusable.yml` calls it. The installation engine (`installer-engine.ts`) never does, so Wrangler rebuilds all three images and starts new rollouts on every deploy.
2. Image keys include file modes. The builder uses umask 077, so a freshly compiled binary is 0700 while the same bytes restored from the cache are 0755. The same image then looks changed. The cache must give both the same mode.
3. 11 of the 60 merges after 2026-12-21 changed the VM agent. In both Dockerfiles that contain a compiled binary, nothing after its `COPY` reads it; later steps only change modes and create directories. `crane append` can therefore put the new binaries on the last fully built image without downloading or rebuilding anything else. `crane` is already in the builder (`installer-builder-bootstrap.sh`).
4. An append base must have been built from the same Dockerfile, copied files, apt, npm, PyPI and URL fingerprints. Otherwise reuse would freeze security updates.
5. When the latest rollout failed, reuse is deliberately skipped to get a fresh digest. Append must be skipped too.
6. `pnpm build` builds the marketing site, the installer and the API's own `tsc` output. The engine uses none of them. Wrangler bundles the Workers from source, and `service-artifact.mjs` bundles the service from source (checked with nothing built).
7. The engine compiles macOS agent binaries that `publish-vm-agent-artifacts.sh` never uploads. `deploy-reusable.yml` already calls `build-linux-amd64 build-linux-arm64`. Using those targets needs no change in `packages/vm-agent`, so the agent release does not change and no node is drained.
8. The CLI cache key is the commit, so it never hits across commits. The CLI has no dependency outside `packages/cli`, but Go stamps the commit into the binary, so the build needs `-buildvcs=false` before it can be keyed by content. `version.json` names the commit and must be written on every deploy.
9. Wrangler rolls containers out in two steps by default. `--containers-rollout immediate` uses one. Waiting took 138 s instead of 236 s for the agent image. An instant chat is interrupted either way, but gradual rollout limits the damage of a broken image, so production and self-hosted installations keep it.
10. The engine config has `stagingMode: true` only for agent deploys while the service is in staging mode. It is not accepted from CI.
11. The pinned uv installer is written out in both the Dockerfile and `deploy-reusable.yml`. The engine needs it too and must not become a third copy.
12. Successful engine runs keep only phase and command durations, so an image that is silently rebuilt every time would not be noticed.

## Implementation checklist

- [x] `installer-build-cache.mjs`: same file modes for built and restored outputs; drop macOS agent files and `version.json`
- [x] Engine: compile only the Linux agent targets
- [x] Publisher (`installer-artifacts.yml`) and build-fit script: same Linux targets, so published files match what the engine expects
- [x] Engine: build only the web app and the packages the Workers bundle
- [x] CLI: reproducible build flags; cache keyed by the `packages/cli` tree and Go version; `version.json` always written
- [x] `container-image-registry.ts` and `container-image-reuse.ts`: signed records of pushed digests (`container-image-records.ts`), `appendFiles`, `appended` outcome, host networking for the builder's Docker
- [x] Engine: run the image step in installations; any failure falls back to Wrangler and is reported
- [x] Record each image's outcome in the stored timings
- [x] One uv install script shared by the engine and `deploy-reusable.yml`
- [x] One-step rollout only with `stagingMode`
- [x] Tests, each guard proven by deleting it once
- [x] Docs: `self-hosting.mdx`, `installer.mdx`, `vm-agent.md` where affected

## Acceptance criteria

- [x] A second deploy with unchanged inputs builds no image and starts no container rollout (test and staging)
- [x] A deploy that changes only the agent appends the binaries, and an instant chat runs the new agent (test and staging)
- [x] An app build with Docker Compose works on the deployed builder image (staging)
- [x] An upstream package change still causes a full image build (test)
- [x] A failed or unreadable latest rollout still gets a fresh digest (test)
- [x] A failed image step does not fail the deploy; Wrangler builds the images (test)
- [x] Production and self-hosted deploys keep the gradual rollout (test)
- [x] The CLI is reused when only other code changed, and `version.json` names the new commit (test)
- [x] A real VM starts, sends a heartbeat and is reachable (staging)
- [x] Before and after times and cost are in the PR

Staging checks were made on staging2 with this branch, not the earlier experiment branch:

- Nothing changed (`ba3202c7f`, jobs `bef3fd1e` and `e40f59ad`): all three images `reused inputs-unchanged`. The second started no container rollout.
- Only the agent and builder binaries changed (`e96712814`, a throwaway commit on top of this branch, job `0db81869`): sandbox reused, the other two appended. An instant chat ran the new agent, a Docker Compose app was built and answered 200, and a real VM sent its first heartbeat after about two minutes and ran an agent.

Times, cost and the final run are in PR #3286.

## Changed during review

- Images were first looked up by registry tag. A tag does not show which deploy pushed it, so digests are now recorded, signed, in the Pulumi state bucket (`container-image-records.ts`).
- One image that SAM's release published ready-made switched reuse off for the others. The step now resolves the rest.
- A completed rollout for another image than the application's also forces a fresh build: Wrangler had updated the application but never started the rollout.
- CodeRabbit found that an application with no rollout history, or one that names no image, was trusted, and that a failed image step could leave pinned images in the Wrangler configuration. Both now lead to a build. A rebuild after a doubtful rollout also skips Docker's layer cache, which on a retry would give the same digest.
- The test review found that nothing drove the whole step across deploys. `container-image-checkout.test.ts` does.

## Left for later (idea `01MAQE6C8W2K1NRP7F65Y0ZPYW`)

Skipping deploys that change nothing deployable, expiring old source copies, a Go build cache, and waiting for rollouts outside the paid container.

## References

- Idea `01MAQE6C8W2K1NRP7F65Y0ZPYW` (measurements and rejected options)
- `tasks/archive/2026-11-15-deploy-container-image-reuse.md`
- `.claude/rules/74-proxy-signals-must-match-the-condition.md`, `.claude/rules/83-no-secret-readback-in-ci.md`
