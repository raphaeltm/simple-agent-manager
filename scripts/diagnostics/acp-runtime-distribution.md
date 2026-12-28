# Pinned Codex runtime distribution

This change distributes the reviewed Codex CLI/ACP adapter with a checksum-pinned
publisher, download route, bounded VM bootstrap and baked Instant image. Since
2026-11-06 every fresh Codex host selects it (`selectSessionCodexRuntime` in
`packages/vm-agent/internal/acp/codex_staging_candidate.go`), whatever the task mode
or interaction configuration, to preserve SAM’s explicit MCP and Code Mode contracts. A
profile env var `SAM_CODEX_C2_CANDIDATE=0` opts that profile's sessions out to the
stock npm adapter (without SAM’s explicit MCP patches), for devcontainers C2 cannot run in (not x86_64, or
Node missing the 22.15 zstd API). Existing hosts retain their executable.

## December 12: GPT-6.3 runtime production release

The upgrade is tracked in [PR #3113](https://github.com/raphaeltm/simple-agent-manager/pull/3113).
The release pairs CLI `0.177.3-sam-c3.1` (upstream `rust-v0.177.3`, commit
`58a34cdec07973026e933ce8ee6d436df11d22b9`) and adapter `2.14.0-sam-c3.1`
(upstream `v2.14.0`, commit `4cbb1beb6f8daf675c4b79fb79123994db70b593`).
The adapter pins its SDK companion CLI to `0.177.3`. No default model/profile changes.
This PR pins identity
`sam-codex-acp-2.14.0-sam-c3.1+cli-0.177.3-sam-c3.1-codemode3`.
The licensed archive is 153529257 bytes, SHA-256
`be83db2b631211f5838d2cee1a855dca1272d2126a2e5cb7352b5f097a5a852c`.
The exact source build passed in [CI run 48971016358](https://github.com/raphaeltm/simple-agent-manager/actions/runs/48971016358)
on SAM commit `d0cff6e26e204a340ae5699e059829d5362ef2d7` (Rust1.99.1, Ubuntu22.04).
Production shipped as commit `65bddfedd604f466e451d98ddc3ccd4dfb5fd6ce` after
[main CI](https://github.com/raphaeltm/simple-agent-manager/actions/runs/48995857796)
and [deployment](https://github.com/raphaeltm/simple-agent-manager/actions/runs/48997353621)
passed. Raphaël explicitly approved skipping staging with a bounded production canary.
Real R2 publication, fresh VM bootstrap, the pinned image build and container rollout passed.
The native Codex canary (task `01M9NJAE4DDJHJ4ZEM4NDS7DNE`, 16:51 UTC) returned
`SAM_GPT63_PRODUCTION_CANARY_OK` and the patched versions above. Its node agent matched
the release commit; the ACP process used `/opt/sam-codex-c2/current/bin/codex-acp`,
and node logs confirmed model configuration `gpt-6.3-astra` before the provider response.
SAM MCP instructions were fetched successfully using production OAuth credentials.
The temporary profile was deleted and the canary workspace completed normal snapshot/sleep
cleanup at 16:55 UTC. A full deployed Instant session remains unexercised;
local runtime-stage verification and the real production image build/rollout cover that path
only to container startup. Public health was not confirmed through Cloudflare protection;
the authoritative deployed-commit account-API check passed.

Upstream includes the host-owned idle-steering fallback, so that backport is removed.
SAM still carries explicit negotiated MCP form/URL modes under Never policy, root/turn
ownership, cancellation and per-service URL completion. The new adapter recovery
supervisor replaces the old process-generation observer; handlers are disposed
synchronously on a crash and completion requires a live generation. A queued-completion
regression fails without those guards, while the live control succeeds.

Local verification against the CI-built patched binaries:

- Adapter typecheck and 135 focused steering/elicitation/permission/recovery tests pass.
- Real SessionHost mid-turn steering passes: the steer reaches model call3 inside
  one turn, which completes once. Idle fallback does not consume input. Exact patched
  version is allowlisted; an unknown patch version is rejected.
- Real Go-to-ACP form and URL probes pass in direct and Code Mode operation, including
  acceptance, denial, cancellation, completion-before-answer, answer-before-completion
  and acceptance without completion. These use a local model and MCP service fixture.
- ChatGPT sign-in, patched CLI `exec -m gpt-6.3-astra`: exact reply
  `SAM_GPT63_PATCHED_PROVIDER_OK`, followed by `turn.completed`.
- ACP `session/set_config_option` selects the exact model; a real prompt completes
  `end_turn`. After an adapter restart, `session/load` and explicit model reapplication,
  another prompt completes with provider usage naming `gpt-6.3-astra`.
  GPT-6.2 Astra/Sol pass the patched ACP probe. Unknown model is rejected with
  `-32602` before a prompt. The previous production CLI0.160.0 returns
  `model_not_found` / `model_not_in_accessible_catalog` for6.3 with the same ChatGPT auth.
- Local source/tag/patch/artifact verification and local pinned installation pass.
  Adapter bundle SHA matches the independently built local tested adapter.
  Official Code Mode helper signature verifies against the exact upstream release
  certificate identity and GitHub Actions OIDC issuer.
- Pinned Instant base image runs Nodev22.23.2 and exposes zstd decompression. Installer
  and candidate gate probe the actual API; unsupported Node fails before creating a root.
- Model/pricing tests cover catalog order, proxy registration, Responses tool routing,
  cached rates and the full-request long-context price above 272,000 input tokens.
- Official model documentation and deprecations were checked on 2026-12-12:
  [6.3 Astra](https://developers.openai.com/api/docs/models/gpt-6.3-astra),
  [6.2 Astra](https://developers.openai.com/api/docs/models/gpt-6.2-astra),
  [6.2 Sol](https://developers.openai.com/api/docs/models/gpt-6.2-sol),
  [deprecations](https://developers.openai.com/api/docs/deprecations).

Upstream issue audit: [ACP#880](https://github.com/agentclientprotocol/codex-acp/issues/880)
reports cold-resume model/mode reset; SAM reapplies the explicit model after LoadSession,
and the real cold-resume provider probe passes. [ACP#882](https://github.com/agentclientprotocol/codex-acp/issues/882)
requires Node22.15+ for startup; installer/candidate feature guards and the pinned image were verified.
[ACP#847](https://github.com/agentclientprotocol/codex-acp/issues/847) concerns shutdown,
[ACP#817](https://github.com/agentclientprotocol/codex-acp/issues/817),
[ACP#804](https://github.com/agentclientprotocol/codex-acp/issues/804) and
[ACP#761](https://github.com/agentclientprotocol/codex-acp/issues/761) concern MCP
configuration/resume/children. [CLI#67421](https://github.com/openai/codex/issues/67421)
reports Windows Code Mode polling (this distribution targets Linux amd64).
Queries for 0.17 auth-refresh and bwrap issues found no matching open reports;
that is not proof of absence. Raphaël approved the staging skip for this release.

## November 5: live steering (C2.3 adapter)

That historical distribution paired Codex CLI `0.160.0-sam-c2.2` (unchanged, byte-identical) with ACP
adapter `2.1.1-sam-c2.3`, identity
`sam-codex-acp-2.1.1-sam-c2.3+cli-0.160.0-sam-c2.2-codemode2`. The adapter patch
[`codex-acp-v2.1.1-sam-c2.3.patch`](patches/codex-acp-v2.1.1-sam-c2.3.patch) backports upstream
2.4.0's `_session/steering` idle behaviour: with `_meta.steering.idleBehavior: "promptRequired"`
an idle session returns `promptRequired` without consuming the input, instead of starting a
detached turn. SAM always sends that flag, so a steer that arrives as a turn ends is queued as the
next prompt rather than run twice.

The immutable archive is 136243963 bytes, SHA-256
`384d0071527848b68df318c04f2e6e040f2eea67131bbd5b6f66cc58f5bd65bd`, under the
`acp-codex-runtime-c2.3-codemode2` GitHub release. The Ubuntu review build is
[run 41948124473](https://github.com/raphaeltm/simple-agent-manager/actions/runs/41948124473); it
passed the adapter's typecheck and test suite. The installer accepts the C2.2 release as the
predecessor and upgrades it in place, as described below. Stock npm `codex-acp` 2.1.1 sessions
still start detached turns, so the VM agent steers a Codex adapter only when it reports this
version or upstream 2.4.0 and later (`session_host_steering.go`); others get a visible queued
fallback. SAM's real-process test
(`session_host_real_adapter_steering_test.go`) drives this build through `SessionHost` with a
local model fixture: idle steer is not consumed, a mid-turn steer reaches the turn's next model
call, and the turn completes once.

## October 5: Sol 6.1 runtime upgrade

That distribution paired Codex CLI `0.160.0-sam-c2.2` with ACP adapter
`2.1.1-sam-c2.2` and the official `rust-v0.160.0` Code Mode host. The CLI includes
`gpt-6.1-sol` metadata. SAM's explicit MCP capability, ownership, cancellation,
and URL completion patches remain applied; the profile's model is unchanged.

The immutable archive is 136245837 bytes, SHA-256
`1fd3c07846581888284ed9c9d02bc1f51e3673610c3688d8da98db47030bfb95`.
Its GitHub asset is under `acp-codex-runtime-c2.2-codemode2`. The Ubuntu 22.04
review build is [run 37237755537](https://github.com/raphaeltm/simple-agent-manager/actions/runs/37237755537).
It passed adapter typechecking and all 1,088 adapter tests (33 skipped).
The helper binary signature was verified with Cosign against the exact
`rust-release.yml@refs/tags/rust-v0.160.0` certificate identity and GitHub Actions
OIDC issuer; its upstream legacy bundle signs the extracted binary.
SAM's real Go-to-ACP process tests cover forms and URL interactions in direct
and Code Mode operation, including denial, cancellation, and completion ordering.
These use a local model fixture and do not prove production provider acceptance.

The download endpoint retains the preceding approved digest for existing VM
agents. The new installer verifies the preceding release's catalog, files,
permissions and notices before atomically activating this release; it preserves
previous bytes and a `previous` link. Unknown or modified predecessors fail
closed. Existing running processes retain their executable; verify upgrades with
a fresh session using the newly deployed VM agent or Instant image.

The sections below record the preceding C2.1 rollout and its historical evidence.

## Offline installer

`install-pinned-codex-runtime.sh <archive> <root>` installs only the reviewed
`codemode2` distribution archive (132578703 bytes, SHA-256
`e85e7bfee875bb0bc0397a546073b324258d4cba2c0e54cb3808c3596825b292`). It verifies
an installer-owned private copy before extraction, checks destination ownership
and permissions, serializes activation with a non-truncating lock, verifies the
external catalog and exact seven-file release, checks executable versions and
atomically changes `current`. A different active identity or modified existing
release is rejected. It does not perform migration or rollback.

The installer requires Linux x86_64, Node 22.15+, glibc/OpenSSL compatible with the
reviewed CLI, Bash, GNU coreutils/tar and util-linux `flock`. It needs write access
to its chosen install root. The production VM install boundary runs as root;
Instant must install during image construction before `USER node`.

`test-install-pinned-codex-runtime.sh <archive>` exercises initial and repeated
installation, unapproved archives, modified catalogs/wrappers, a different
active identity, root symlinks, lock symlinks/hardlinks preserving an unrelated
canary, archive replacement while blocked on a lock, and concurrent installers.
Independent review found and reverified fixes for the input verification race
and truncating lock open. Same-user/root adversaries are outside the filesystem
trust boundary; another user must not control the destination or its ancestors.

## Release gates

Publication, VM bootstrap, image construction, fresh VM automatic selection,
VM form/URL continuation and Instant permission continuation have evidence below.
The final Instant Codex form/URL and fresh-stock rollback results are recorded
in the October 3 final matrix below. These are live runtime/browser results,
separate from image-build verification.
Production activation and stack integration remain pending.

## Licensed distribution archive

The final package is distinct from the earlier manual-test tar. The deterministic
`package-pinned-codex-runtime.sh` verifies private copies of the reviewed build
manifest and the unchanged seven-file runtime catalog. It retains CLI/adapter
licenses, source/build provenance, dependency lockfiles, and the upstream helper
signature under `notices/<identity>` with a separately pinned catalog.

Two independent uncompressed assemblies were byte-identical; deterministic
`gzip -n` produces the publication archive: 132578703 bytes, SHA-256
`e85e7bfee875bb0bc0397a546073b324258d4cba2c0e54cb3808c3596825b292`.
The installer now accepts only this archive and verifies/retains its metadata.
Root-install/unprivileged-execution, tamper rejection, permissions, concurrency,
and interrupted notices publication recovery pass locally.

The explicit `scripts/deploy/publish-codex-runtime-artifact.sh` uses only the
content-addressed R2 key, refuses a differing existing object or ambiguous lookup
failure, and verifies the stored size and single-part MD5 ETag over R2's S3 API
after upload (`HEAD`, no full readback). Its six scenarios pass with a mocked
S3 endpoint (`scripts/deploy/test-publish-codex-runtime-artifact.sh`). The archive has been published to the experimental GitHub prerelease and its anonymous HTTPS download verified; R2 publication and anonymous Worker download were verified in staging. The download route accepts only the
exact release and Linux amd64; unsupported platforms and absent storage fail
closed. The existing Worker binary streaming helper provides immutable headers.

Publication and runtime verification results are recorded below. They do not
automatically enable production ACP; operational rollback and release disposition
remain explicit gates.

The compressed archive is below pinned Wrangler’s 300 MiB REST upload limit;
the publisher and mocked transport both enforce that bound before upload.

## Opt-in VM bootstrap

After a rented VM first installs the runtime, it installs it once more in a throwaway
container and keeps that as a copy (`codexRuntimeCopy` in
`packages/vm-agent/internal/acp/agent_copy_specs.go`). A later container without the
runtime tries the copy first, outside the installation gate, and the verification below
runs on the copied files too. The rest of this section describes the install from the
control plane, which runs when there is no usable copy.

Explicit C2 candidate sessions verify the release as the container user on every
start. Missing or invalid files enter the same serialized installation gate as
stock agents; the embedded, reviewed installer downloads only the pinned archive
from the configured control plane and runs as root. Other users cannot replace
its destination or catalog. Instant remains verification-only at runtime.

`CODEX_RUNTIME_INSTALL_TIMEOUT` (default `5m`) includes queue wait, verification,
download and installation. Every Docker exec command also carries a remaining-time
container deadline because killing the Docker client does not stop its child
processes. `CODEX_RUNTIME_INSTALL_KILL_GRACE` (default `5s`) bounds the grace between
TERM and KILL inside the container; processes may persist only for that grace after
the deadline. Abrupt cancellation before the deadline leaves the independent
container deadline in force. A failed bootstrap never falls back to stock while
claiming the patched identity. The shared gate now respects cancellation while
queued. Local tests cover concurrent installation, a stalled verifier/downloader,
a nearly exhausted queue budget, and Instant refusing a missing baked release.

## Instant and clean-install preparation

`make -C packages/vm-agent prepare-container` stages the exact archive and canonical
installer before building the VM binary. The default source is the dedicated
`acp-codex-runtime-c2.1-codemode2` GitHub release asset, always checked against the
fixed SHA and size. `CODEX_RUNTIME_ARCHIVE` allows an offline local archive with
the same identity; it cannot override the accepted digest. No artifact credential
or already-deployed Worker is required for a fresh installation.

The Dockerfile installs in a separate Node22/glibc stage and copies only the
verified runtime tree into the final image before `USER node`. The compressed
archive is not retained in final image layers. Stock binaries remain present;
fresh Codex hosts use the patched runtime unless the profile marker opts out with
`SAM_CODEX_C2_CANDIDATE=0`. Deployment
publishes that same prepared archive to the stack's R2 before Worker publication,
including first installation and skip-agent deployments.

**Publication verified:** the canonical GitHub prerelease asset is available at
https://github.com/raphaeltm/simple-agent-manager/releases/tag/acp-codex-runtime-c2.1-codemode2 .
Anonymous HTTPS preparation downloaded it and verified the exact size/digest.
Local offline preparation and mocked download/failure checks also pass. Actual
Docker installation and unprivileged verification subsequently passed as recorded below.

## First staging deployment finding

Run `37093512280` passed Pulumi Up, archive preparation, migrations and VM binary
publication, then failed while reading the Pulumi R2-backed state in the new
runtime publication step. That step lacked the two AWS credential mappings
already used by the adjacent VM publication step. The runtime publisher itself
was not reached; API Worker deployment and smoke tests were skipped. Readback
confirmed the prior Worker and all three ACP flags false; staging Environment
ACP overrides were removed. No test compute was provisioned.

The workflow now forwards the same existing R2 credentials for its state lookup.
Independent review passed and all 48 deployment workflow tests passed, including
a regression for the missing credentials and publication ordering. Actual R2
runtime publication and image/runtime verification were checked in the subsequent runs below.

The corrected run `37094388787` published and read-back verified the immutable
R2 archive. An anonymous download through the deployed Worker route matched the
pinned SHA. However, the Instant install stage lacked `libssl.so.3` and its binary
version check failed. Worker publication had already applied the candidate and
flags before Docker failure; root removed the overrides and started rollback
`37095050543`. No test compute was created.

Both Docker stages now explicitly install the CLI's non-glibc shared libraries:
`libssl3`, `liblzma5`, and `libgcc-s1`. Independent dependency review passed. The
actual install stage built locally in Docker, then payload checksums and exact
CLI/adapter versions passed as unprivileged `node`. The reusable
`scripts/ci/verify-codex-runtime-image.sh` also passed locally and now runs in VM
Agent Integration CI, including when the Dockerfile or preparation changes.
Full CI `37095438521` passed on `2233f15c4`, including this image check.
Staging deployment `37096164701` then passed the final image build and smoke tests.

## Fresh VM form verification (2026-10-03)

On staged `2233f15c4`, a fresh compatible VM automatically installed the reviewed
runtime. Both exact versions and payload checksums passed as the workspace user;
no manual archive upload or root installation was used. A real Codex MCP form
reached Cloudflare, rendered in the browser, and received the browser answer.
Cloudflare recorded `delivery_confirmed` / `confirmed`; the fixture accepted it,
and the browser rendered the final `ACP_FORM_CONTINUATION_COMPLETE` response.
The coordinator personally inspected that final screenshot.

The VM, workspace, temporary profile and MCP connection were deleted within the
bounded window. The original staging user's model settings were restored and
compared; the node list and independent D1 fixture queries were empty. All three
staging Environment overrides were removed; rollback run `37098197230` succeeded with smoke tests and all flags read false.
Production was unchanged. URL cases and automatic selection were verified in
the subsequent window below.

## Runtime selection and UI follow-through

The executable is selected once per host: the reviewed runtime by default, the stock
adapter only for a profile marker of `0`. Until 2026-11-06 selection keyed on the
session-start interaction configuration (forms or URLs on), which the control plane
enables only for conversation-mode tasks, so task-mode Codex sessions ran stock and
could not steer. Changing configuration on an existing host does not swap its
executable, and a profile marker that is removed or changed fails closed. A separate selection mutex preserves startup's existing host-lock
contract. Focused race tests cover flags, restart, invalid markers and config.

Untitled form fields now display the schema property name rather than a UUID.
The exact name was chosen over humanization or a generic label to preserve field
meaning. DOM IDs and submitted property keys are unchanged. Unit tests cover
untitled string/array labels and title precedence. Mobile and desktop Playwright
checks passed; the coordinator inspected both screenshots. The changed labels,
inputs and actions are readable, with rubric scores 4/5 for hierarchy, clarity,
mobile usability, accessibility and system consistency. The mobile screenshot is
scrolled to the answer controls; the floating session header remains above them.

- [Mobile form](https://github.com/raphaeltm/simple-agent-manager/blob/472c847c786a1d11d85ea1be847a86a589e9d48c/docs/notes/acp-runtime-screenshots/acp-form-empty-mobile-375x667.png)
- [Desktop form](https://github.com/raphaeltm/simple-agent-manager/blob/472c847c786a1d11d85ea1be847a86a589e9d48c/docs/notes/acp-runtime-screenshots/acp-form-empty-desktop-1280x800.png)
- [Live VM continuation](https://github.com/raphaeltm/simple-agent-manager/blob/472c847c786a1d11d85ea1be847a86a589e9d48c/docs/notes/acp-runtime-screenshots/vm-form-continuation.png)

## Automatic selection, URL completion and Instant permissions (2026-10-03)

Full CI `37098949903` and staging deployment `37099713242` succeeded at
`a460f7fd758b65f8f1a803916a2b229597aa0247`, including final image construction
and smoke tests. A fresh VM profile omitted the explicit candidate marker.
The workspace-user version and checksum checks confirmed automatic selection
of CLI `0.156.1-sam-c2.1` and adapter `1.13.1-sam-c2.1`.

Real Codex URL requests passed both orderings through the browser and Cloudflare:

- Answer first: opening the external page left the interaction pending. Browser
  Continue reached `delivery_confirmed/confirmed` while `urlCompletedAt` remained
  null, including a subsequent check. Completing the controlled external service
  then recorded completion and produced `ACP_URL_CONTINUATION_COMPLETE_SECOND`.
- External completion first: the service notification populated `urlCompletedAt`
  while the human answer remained pending. Browser Continue then confirmed answer
  delivery while preserving completion, followed by `ACP_URL_CONTINUATION_COMPLETE`.

The coordinator personally inspected the final continuation screenshots. Two
other attempts expired unanswered during test-browser setup/loading and were
cancelled/interrupted; those attempts are not counted as successful continuations.
No API answer substituted for the browser. The VM, workspace, profile and MCP
connection were deleted; original user model settings were restored and compared.
Independent D1 checks found no fixture VM/workspace row before Instant started.

The sequential Instant Claude fixture received a browser permission answer and
Cloudflare confirmed delivery. Its initial Python canary failed because Python
was absent in the image. A distinct Node canary was then browser-approved:
interaction `d42aeaf9-5884-4cd2-923d-073ea64e9ec4` reached
`delivery_confirmed/confirmed`, and the persisted assistant transcript contained
`ACP_INSTANT_PERMISSION_COMPLETE`. Desktop/mobile permission screenshots were
personally reviewed. Final-page capture timed out during page loading, so there
is no final Instant screenshot claim. This verifies Claude permissions, not
Instant Codex form/URL execution or a live baked-runtime identity check.

Instant cleanup completed at 06:20 UTC, within the 20-minute cleanup target:
the first stop returned 500 after changing the workspace to stopped; an
idempotent retry returned `workspaceDeleted=true`, workspace GET returned 404,
and the temporary profile was deleted. D1 retains workspace and synthetic node
as deleted tombstones; node runtime termination was confirmed at
`2026-10-03T06:20:19.772Z`. No test VM remains. All three staging Environment
ACP overrides were removed. Rollback `37102710169` succeeded, including smoke tests. All three effective
flags were read false during rollback. Later staging deployments belong to
separate verification work; obtain a new serialized slot before further testing.
Production and the shared Sol profile were unchanged.

## Permission command wrapping

Live Instant screenshots exposed an unbroken command extending beyond its mobile
card. The heading now has a constrained width and wraps anywhere without hiding
permission scope. The exact Node command regression failed before the fix
(heading right edge 433.86px, card right edge 313px at a 375px viewport) and passed
on mobile and desktop after it. Text-range bounds and card bounds are asserted;
web typecheck and changed-file lint passed. The coordinator personally reviewed
both replacement screenshots: full command and answer controls are readable.

## Bounded artifact and executable hardening

The runtime installer resolves Docker once to an absolute path and verifies
binary/ancestor ownership and write permissions before execution. A writable
PATH shadow is rejected before verification or privileged installation. Focused
Go tests pass, including rejection canaries; independent read-only security
review found no actionable issues.

The review-artifact builder now restricts initial/redirected curl protocols to
HTTPS and installs adapter dependencies with `npm ci --ignore-scripts`. Typecheck,
build and nine targeted permission lifecycle tests passed. The resulting adapter
is byte-identical to the reviewed artifact. A broad upstream suite and its
one-worker retry were killed by workspace OOM; neither is reported as passing.
Further local checks use explicit test files, bounded memory and one process at
a time. No Rust rebuild or runtime archive change was required.

## Final Instant matrix and rollback (2026-10-03)

Full CI `37121769606` passed at `e27c4d092`; staging deployments
`37122006482` and `37129245923` passed including smoke tests. The latter ran
with all three explicit ACP overrides true and the matching required runtime.

An external fixture on one staging VM avoided tying the MCP service lifetime
to the Instant client's sleep/restart cycle. In fresh Instant workspace
`01M4149PRFD0WWMBWTKYSZ99AS`, chat `7d091f21-bbc2-4545-a812-0780dcfca1d8`,
actual tool output classified its own parent executable as
`ACP_ACTIVE_RUNTIME=candidate`. No explicit candidate profile marker was used.
The earlier Instant version command reported CLI `0.156.1-sam-c2.1` and adapter
`1.13.1-sam-c2.1`.

- Form `5f99398f-d2b6-4f07-b778-55babb774a73` was answered in the browser.
  Cloudflare recorded `delivery_confirmed/confirmed`; the external MCP service
  recorded acceptance and the same turn emitted `ACP_FORM_CONTINUATION_COMPLETE`.
- URL `62842f67-18f2-478b-9eec-57968de93975` was opened and accepted in the
  browser. Confirmed delivery remained separate from completion for three
  seconds; the controlled external service was then completed in its browser
  tab. Cloudflare recorded `urlCompletedAt=1791039538768`, and the same turn
  emitted `ACP_URL_CONTINUATION_COMPLETE`.
- Both final desktop screenshots were personally reviewed; the URL marker is
  appended to the preceding streamed assistant text, rather than a separate
  exact-text DOM node. Desktop/mobile stress screenshots remain the layout
  evidence for each changed card.

Rollback `37127858726` passed deploy and smoke with all three flags false.
A fresh Instant GPT-5.5 session emitted real tool output
`ACP_ACTIVE_RUNTIME=stock` and the browser final `ACP_STOCK_ROLLBACK_COMPLETE`;
its screenshot was personally reviewed. Stock GPT-6 Sol instead returned
provider HTTP 400, `model 'gpt-6-sol' is not enabled in rustponsesapi`; that
attempt is not a successful rollback turn. Shared Sol was never changed.

Failed attempts are not included in the passes: a co-located MCP fixture
became unreachable across Instant lifecycle transitions; the first external
form hit the fixture SDK's 60-second default timeout (requested at
1791038851034, timeout at 1791038911040). Its browser answer reached Cloudflare
only about 240 ms before that timeout, so confirmed transport did not establish
provider continuation. Subsequent prompts in that timed-out session emitted
no new tool call; the agent reported an unavailable tool despite a healthy
external endpoint, and no underlying cause was proven. A fresh session with
an already-open browser answered the successful form within 2.5 seconds and
completed both interactions in one turn. This is not a claim that an upstream
request can survive a timeout or runtime loss, nor a successful timed-out-session
reconnect test.

Cleanup completed about 15:01 UTC: Instant stop returned workspaceDeleted=true,
GET workspace 404, temporary profile/MCP connection removed, and original user
model settings restored. The external VM node `01M4137KT7075F33BVKZGAMY4P`
was deleted (HTTP 200); workspace deletion returned 404 and GET nodes returned [].
Independent D1 readback found no VM node/workspace row; Instant has a deleted
workspace tombstone. The VM lifetime was under 23 minutes, below the 30-minute
hard cap. All three staging Environment overrides were removed again; final
rollback `37131804167` is running and must pass with effective false readback
before release cleanup is complete. Production is unchanged at this checkpoint.
