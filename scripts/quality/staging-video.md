# Choose evidence before reserving staging

Read **Secret Scan** on the ready PR. It uses the event's base and head,
the entire Git diff from their common ancestor and both paths of moves.
“Reused verified record” means keep the existing staging evidence and
check the selected jobs again without reserving another turn.
“No staging turn” replaces the deployment, smoke and video with CI proof.
Link that CI run and the selected jobs in the PR. The required Durable
Object Workers gate checks each result in the same run. Missing, failed
or skipped proof blocks merge. A push requires a fresh decision.

- **Repository prose** passes Git's whitespace and conflict-marker check.
  This covers non-executable Markdown under docs, specs, tasks and agent
  guidance, root README/AGENTS/CLAUDE, app and package AGENTS files, the PR
  template and the two quality guides. Run `pnpm quality:agent-context-budget --check`
  for steering changes.
- **Tests** require the corresponding passing suite. Recognized paths include
  API and web unit and integration tests, Workers tests, selected Playwright
  audits, ordinary VM agent and CLI Go tests and listed CI wiring tests.
  Code Quality Checks covers its listed `ci-*.test.ts` files. Validate
  Deploy Scripts covers top-level `scripts/quality/*.test.ts` files whose
  names start with `deploy` or `release`, contain `worker-bundle`, or have
  the stem `claude-workflow`, `sync-wrangler-config` or `do-migration-compatibility`.
  Use letters, digits, hyphens and underscores in these stems.
  SonarCloud gate scripts and their tests also start Validate Deploy Scripts,
  but still require staging.
  Fixture changes require a matching suite test. Staging smoke, quarantined
  audits and unknown paths still require staging.
- **CI** requires the changed job itself to pass. See the exact list in
  [staging-proof.ts](staging-proof.ts). Only mapped CI tools and edits to
  runner or timeout settings of known jobs in `ci.yml` qualify. Commands,
  job graph changes and tools shared with deployments require staging.
  Only `coderabbit-bot-review.yml` has a dispatch-only exception. Secret
  Scan compares the parsed workflow with the base. Only known runner or
  timeout edits and adding the `coderabbit-review` environment qualify.
  The PR owner must link and report the first real dispatch from main after
  merge. All other workflows and changes to the selector require staging.
- **Marketing site** changes under `apps/www/{src,tests,public}` need
  successful Workspace Quality Surfaces and Test other packages jobs.
  The site ships separately to Pages. Verify lint, types, build, links
  and desktop/mobile browser evidence. The installer also copies the
  Chillax variable font, favicon and SAM head image. Those files, package
  inputs, build scripts and Pages controls under `public/_*` still need staging.

Combine these categories only when every path qualifies. Labels and PR
text cannot select a category. Shipped content, handlers, config, migrations,
cloud-init, deployment changes and any uncertainty require staging. Resolve
Git or validation errors before proceeding.

## Reusing a recording on the same PR

Keep the original verified block unchanged, including its recorded SHA,
Library link, digest and timeline. When Secret Scan verifies an exact-head
record, it saves only a fingerprint of that block as a GitHub Actions
artifact. Reuse requires an unexpired matching fingerprint from PR CI at
the recorded SHA. A missing receipt (including one predating this check)
or an unavailable lookup requires fresh proof or a successful retry.
On the new head Secret Scan checks the
live PR and requires the recorded commit to be on this PR's first-parent
history after it diverged from the base. Every subsequent commit must
contain only recognized tests, root README or Markdown under docs, specs
and tasks, or public prose as described below. The affected suites must
pass again. Skipping CI never counts.

Non-executable Markdown and MDX prose under `apps/www/src/content/docs/`
or `apps/www/src/content/blog/` can retain a receipt. Both site jobs must
pass. Secret Scan parses both versions without executing them. Keep
frontmatter, links and images (including labels, alt text and references),
code blocks, directives, components, imports and expressions unchanged.
Raw HTML in Markdown requires a fresh
recording, as do edits the parser cannot classify.

Redo staging for any other change, even if later reverted. Merges,
unrelated histories, changes to rules, workflows, other site files and runtime files
all need a new recording. A new commit on main alone does not change the
PR head. Reviewers must check the linked bytes and recorded commit. CI
validates the visible record and Git history, not private Library contents.

## Show what the PR fixed

For staging, leave one short, annotated MP4 in the project Library. A reviewer
should understand the problem, how you changed the solution and the decisive
result on mute. Nobody needs to wait for Raphaël to watch.

## Record the work

1. Plan the proof before testing. Use the reviewed commit and the installation
   you reserved under [rule 13](../../.claude/rules/13-staging-verification.md).
   Capture the action, its result and any important failure you corrected.
   Keep the final successful run identifiable. Label earlier footage with its
   commit and explain what made you change course. If there was no detour,
   describe the actual change from the previous behavior.
2. **UI** — record the real interaction in Playwright. Keep the click and
   resulting state in view. Keep the separate mobile and desktop screenshot
   evidence. **No UI** — show a real staging request or command followed by
   its sanitized response, log, metric or state transition. Correlate them
   with a harmless test label. Zoom in on the decisive field and explain
   the technical consequence. For CI or tooling, show the actual gate fail
   and pass on controlled inputs alongside the real staging run it supports.
   Label local controls as local. A green build or generic dashboard alone
   cannot demonstrate the fix.
3. Use disposable data. Keep credentials, sign-in, tokens, cookies, private
   names, headers, raw logs and unrelated chats out of the capture. Allowlist
   fields before displaying terminal output. Check captions too, since the
   PR is public. Re-record unsafe footage. Keep raw media under `.tmp/`.

For Playwright, authenticate with the staging procedure first. Record a fresh
page in a context with that authenticated state in memory.

```js
const context = await browser.newContext({
  storageState: await authenticatedContext.storageState(),
  viewport: { width: 1280, height: 800 },
  recordVideo: { dir: '.tmp/proof/', size: { width: 1280, height: 800 } },
})
const page = await context.newPage()
const video = page.video()
try {
  // Exercise the real staging feature here. Assert its visible result.
} finally {
  await context.close()
  await video.saveAs('.tmp/proof/run.webm')
}
```

For terminal evidence, record a dedicated window showing only sanitized
output, or stream that output into a recorded Playwright page using
`textContent`. Preserve the real sequence. Never substitute simulated
results, slides or still screenshots for a run.

## Cut and annotate

Run from the repository root in the Linux workspace. Install Git, FFmpeg
with libx264 and drawtext, and ffprobe under `/usr/bin` with a Sans font available. Write a local edit list like `.tmp/proof/plan.json`.
Replace the example with real observations, times and paths.

```json
{
  "pr": 123,
  "installation": "staging2",
  "scenes": [
    { "source": ".tmp/proof/run.webm", "start": 1, "seconds": 5,
      "label": "Why", "text": "A retry used to submit the same order twice." },
    { "source": ".tmp/proof/run.webm", "start": 7, "seconds": 6, "speed": 2,
      "label": "Change", "text": "Disabling the button missed retries. The API now checks the request ID." },
    { "source": ".tmp/proof/run.webm", "start": 23, "seconds": 6,
      "crop": [80, 120, 800, 360], "highlight": [30, 70, 260, 56],
      "label": "Proof", "text": "The second call returns the same order ID. Only one order exists." }
  ]
}
```

Use `staging` or `staging2`. Repeat labels for extra beats. Pick a start
in source seconds and a whole number of seconds on screen. Speed 2 consumes
twice that much footage and labels the cut. Skip dead time by moving the
next start. Keep decisive actions readable at normal speed. Include both a tight
crop to zoom and a highlight around the evidence. Both arrays are in
pixels as left, top, width, height. Highlight coordinates start at the
cropped image's top left. Leave space around the whole control or log line.

```sh
tool=scripts/quality/prepare-staging-video.ts
pnpm exec tsx "$tool" render .tmp/proof/plan.json .tmp/proof/staging.mp4
```

The renderer takes real clips, discards audio, burns in the commit, speed,
labels and captions, and writes a silent H.264 MP4. Check every cut, including
the first and last frames, at normal playback speed and phone width. Read
each caption aloud to check pacing. Fix clipping, ambiguous highlights,
small text or uncovered private data before upload.

## Verify and attach

1. Use `upload_to_library` with directory `/pr-evidence/<PR number>/`.
   Confirm the filename, folder and `video/mp4` type. Never commit evidence.
   If quota blocks upload, shorten the cut or report the blocker. Preserve
   other people's files.
2. Use `download_library_file` with that exact file ID and target directory
   `.tmp/proof/download`. Review the uploaded copy. Use the actual path in
   `downloadedTo` below. Set `preview` to the canonical project
   Library link ending in `/library?preview=<fileId>`. Then run

   ```sh
   pnpm exec tsx "$tool" verify .tmp/proof/plan.json .tmp/proof/staging.mp4 \
     .tmp/proof/download/staging.mp4 "$preview" --reviewed
   ```

3. Replace the entire **Staging video** section in the PR body with the
   output, including its heading. Keep it visible outside code fences and
   comments. The verifier compares bytes, checks the edit plan digest and
   commit against the recording, probes the stream and duration, and decodes the whole download.
   Do not handwrite the record. A reviewer should open the linked file,
   check the digest and match each claim to the visible result. If the
   file is missing, inaccessible or misleading, stop the merge.
4. After a push, retest changed behavior. Regenerate evidence unless
   the reuse check above accepts the original record. After a body edit, wait for the fresh required check. A draft
   can be prepared without evidence. A ready PR stays blocked until attached.

The required workflow checks the current PR number, commit, installation,
project preview URL, digest format, timed annotations and playback review.
It cannot authenticate to the private Library or judge accuracy. Never put
Library credentials in Actions. Fork maintainers can set repository variable
`SAM_VIDEO_LIBRARY` to their HTTPS project Library URL without a query string.

A maintainer can supply evidence on a bot or contributor PR.
