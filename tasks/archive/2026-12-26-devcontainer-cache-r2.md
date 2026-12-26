# Move the devcontainer build cache to R2 and remove unused registry credential paths

Supersedes `tasks/backlog/2026-11-22-remove-dead-registry-push-credentials.md`.

## Problem

Full-profile workspaces build the repository's devcontainer. The registry-backed build cache was meant
to make that fast on a fresh node, but the restored image never reaches the build. App publishing
already moved to R2 artifacts, which left registry credential code with no user. Move the cache to R2
objects reached through short-lived presigned URLs, and delete the registry credential paths.

## Research findings

- `writeMountOverrideConfig()` (`packages/vm-agent/internal/bootstrap/bootstrap.go`) writes a top-level
  `cacheFrom` key. The devcontainer CLI (0.93.0) reads only `build.cacheFrom` and its `--cache-from`
  flag, so `docker buildx build` gets no cache source.
- `PushCacheImage()` (`packages/vm-agent/internal/cache/cache.go`) saves the running container's image.
  That is the CLI's derived `-uid` image, which has no inline cache metadata. Its parent (same name
  without `-uid`) has it.
- Production, last 30 days (`lifecycle_phase_timings`): the first full workspace on a fresh node spends
  about 430-480 s in `devcontainer_up`; later ones on the same node about 200-250 s.
- Measured locally on SAM's own devcontainer, Docker 29, 8 vCPU:

  | Case                                                                                      | Time                    |
  | ----------------------------------------------------------------------------------------- | ----------------------- |
  | No cache: base image pull + build                                                         | 37 s + 130 s            |
  | `docker save` archive unpacked, used as `--cache-from type=local`, containerd image store | 49 s, every step cached |
  | Same, overlay2 image store                                                                | 53 s, every step cached |

  Archive: 1.06 GB (containerd store, compressed layers), 2.84 GB (overlay2, uncompressed layers).
  `docker save` takes 15-19 s.

- A stored archive with one damaged layer made BuildKit fetch it again and again; the build had not
  finished after 250 s. The agent therefore checks every blob before the build starts.
- A fully cached rebuild has the same layer list as the archive, so `RootFS.Layers` tells whether an
  upload would change anything.
- Presigned URL machinery exists: `getR2ObjectUrlSigner()` (`apps/api/src/services/r2-s3-client.ts`),
  `verifyWorkspacePublishCallback()` (`apps/api/src/routes/projects/_callback-auth.ts`).
- The registry push-credential route has no caller in the VM agent. No stored release refers to a
  registry that needs SAM's credential.

## Design

- `POST /api/nodes/:id/workspaces/:workspaceId/devcontainer-cache/{download-url,upload-url}`
  (`apps/api/src/routes/devcontainer-cache-callback.ts`), authenticated with the node's callback
  token. The workspace's own token is not accepted: processes inside the devcontainer can read it.
  A person's own machine and an Instant container are not served. The object key comes from the
  workspace row (project, owner, repository, config name) plus the CPU architecture. The request can
  never name a key. The upload URL is signed for one exact size.
- The VM agent streams the archive from R2 into a temporary directory, passes it to `devcontainer up`
  as `--cache-from type=local,...`, and removes it after the build. If the build fails with the cache,
  it retries once without it. A build with the stored image may use a third of the provisioning time
  that is left and the retry two thirds, so the default image keeps at least two ninths. With the
  30-minute default that is 10, 13 and over 6 minutes.
- After a build that changed the image, the agent saves and uploads in the background.
- Docker Compose devcontainers are not stored: Compose does not accept this cache source.
- One object per key, overwritten in place, deleted with the project. An R2 lifecycle rule expires objects 30 days after upload.

### Work bounds (rule 81)

- Outer limit: a 4 GiB archive (R2 single PUT allows about 5 GiB; larger images are not cached).
- At 50 MB/s a 4 GiB transfer takes about 86 s; the download deadline is 3 minutes, after which the
  workspace builds without a cache. Upload runs in the background with a 10 minute deadline.
- Temporary disk: one unpacked archive while building, one archive while uploading; both check free space.
- R2 growth: at most one object of up to 4 GiB per project, owner, repository, config and architecture, for 30 days.

### Rollout

- Older agent, new control plane: no cache field arrives, its GHCR login fails as before, and the agent
  builds without a cache.
- New agent, older control plane: the URL route is missing (404) and the agent builds without a cache.
- `DEVCONTAINER_CACHE_ENABLED=false`, or no presign configuration: the route answers "disabled".
- The GHCR login fallback is removed: GitHub App tokens cannot push there, so it never filled a cache.

## Implementation checklist

- [x] API: R2 cache service and callback route; settings for size and URL lifetime
- [x] API: stop sending cache credentials in workspace dispatch
- [x] API: remove the registry push-credential route, its services, tests and environment variables
- [x] API: deploy release payload carries no registry credentials
- [x] API: image tag resolver uses anonymous access only
- [x] VM agent: R2 cache client (restore, save, fingerprint, disk checks, URL-free errors)
- [x] VM agent: `--cache-from` wiring, retry without the cache, remove the override key and GHCR login
- [x] VM agent: remove cache credential request fields, deploy registry login, unused publish types
- [x] VM agent: install the `docker buildx` plugin where the distribution's Docker package lacks it. Found on
      staging: without it the devcontainer CLI uses Docker's older builder, which records no build cache, so
      nothing was stored
- [x] Infrastructure: R2 lifecycle rule for `devcontainer-cache/`
- [x] Deploy scripts, env reference, docs, rules and code comments
- [x] Remove `.github/workflows/devcontainer-cache-experiments.yml` if nothing needs it

## Acceptance criteria

- [x] No API response or VM payload carries a registry credential, tested at the real dispatch and deploy
      callback boundaries with tests that fail on the old code
- [x] A URL issued for one project cannot reach another project's cache object (with an owner control)
- [x] Public images still deploy; release tag resolution still works for public registries
- [x] Cache failure (missing, slow, corrupt, too large, disk full, disabled) never blocks a workspace
- [x] An unchanged image is not uploaded again
- [ ] Staging, real VM: the first full workspace fills the cache, a second on a fresh node uses it, and an
      app publish and deploy still works
- [ ] Before/after timings recorded in the PR

The two open criteria need the staging run. PR #3292 records their result and does not merge without it.

## References

- `.claude/rules/34-vm-agent-callback-auth.md`, `54`, `56`, `69`, `81`
- `tasks/archive/2026-06-23-r2-first-compose-publish-image-transport.md`
- `tasks/archive/2026-05-11-cloudflare-managed-devcontainer-cache.md`
