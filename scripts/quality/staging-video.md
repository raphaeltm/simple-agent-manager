# Show what the PR fixed

Before merging, leave one short, annotated MP4 in the project Library. A reviewer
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

Use a name from `scripts/deploy/staging-services.json`. Repeat labels for extra beats. Pick a start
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
4. After a push, retest changed behavior and regenerate evidence for the
   new head. After a body edit, wait for the fresh required check. A draft
   can be prepared without evidence. A ready PR stays blocked until attached.

The required workflow checks the current PR number, commit, installation,
project preview URL, digest format, timed annotations and playback review.
It cannot authenticate to the private Library or judge accuracy. Never put
Library credentials in Actions. Fork maintainers can set repository variable
`SAM_VIDEO_LIBRARY` to their HTTPS project Library URL without a query string.

Only repository Markdown at the root, under docs, specs, tasks and agent
guidance directories, or named AGENTS.md is exempt. Shipped site content,
scripts, tests, configuration and mixed changes require evidence. A maintainer
can supply it on a bot or contributor PR. No label, checklist classification
or lack of UI waives the gate.
