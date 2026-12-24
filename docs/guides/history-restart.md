# Restarting SAM's git history (runbook)

Raphaël approved restarting SAM's history in the same GitHub repository (idea
01M9R56G5VCK40K2P9037Y13NC): one new root commit with `main`'s current tree becomes `main`, and
the old `main` stays reachable under an archive tag so existing permalinks keep working. This page
is the cut-over procedure. It has **not** been run; it needs Raphaël's timing.

In a SAM session the shell has no GitHub token. An agent runs the read-only steps (`plan` and the
`gh api` checks) through `exec_with_secrets` with `github: { access: "read" }`.
`ruleset-open`, `ruleset-restore` and `run` change the ruleset, force-push `main`, push tags and
create a release, so they need a repository admin's token: Raphaël runs those three.

## What already handles a new root

| Path                                                     | How it copes                                                                                                                                                                                                                                                                       |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Installation service updates (owner)                     | The forward-only check answers `history-replaced`; the owner approves one update to a release on GitHub `main` (`apps/installer/src/service/history-replaced.ts`, `jobs.ts`). It is audited and becomes the new baseline.                                                          |
| Installation service deploys (agents)                    | Refused with `HISTORY_REPLACED` in production mode; staging mode never checks order (`agent-deploy.ts`).                                                                                                                                                                           |
| Installation service internal repo                       | The sync refills unrelated history (`sync-supervisor.ts`, "No history in common").                                                                                                                                                                                                 |
| Daily release (`.github/workflows/release.yml`)          | Releases the first green commit of the new history when the previous CalVer release shares no history with `main`, and logs it. Shared history still skips.                                                                                                                        |
| Edge channel (`.github/workflows/edge.yml`)              | Cannot fast-forward `edge` into the new history and fails with an error naming this guide. Delete the `edge` branch once the restart is done; the next green `main` CI run recreates it on the new history.                                                                        |
| Versioned releases (`.github/workflows/cut-version.yml`) | A new version must contain the previous version's commit, so **Cut Version** refuses every version while the newest version tag belongs to the old history. There is no override: decide by hand what to do with the old version tags before cutting one on the new history.       |
| Production deploy (`deploy.yml`)                         | Manual dispatch only since production moved to its installation service; deploys the tip after its own CI, no ancestry check. The VM agent release is a content hash of the agent's build inputs (#3121), the same on any history; the script refuses to run on a main without it. |

Every other git-ancestry or full-history dependency found in deploy, release, CI and installer code
is listed with its verdict (fixed, fine or moot) in PR #3127's description. Notably
`scripts/deploy/durable-object-migrations.ts` reads the `wrangler.toml` migration list, not git.

## Before the cut-over

1. The staging switch is complete and #3121 (content-hash VM agent release) is merged and deployed.
   The external self-hoster's fork sync (`update-self-hosted.yml`) stops working at the cut-over;
   he can move to the installer before or after it (a new takeover works the same on the new
   history), so tell him before the cut-over.
2. **Every installation service runs code that knows about a replaced history.** A service gets
   new code only from a successful owner-approved update, which a service from before PR #3127
   could no longer pass after the cut-over (`self-update.ts`). So, before rewriting `main`:
   - a release containing PR #3127 exists;
   - every installation service that is not in staging mode (production once taken over, the
     self-hoster's) has updated to that release or later, and its page shows the service update
     succeeded (`serviceUpdate` status `updated` or `current`);
   - each staging service, likewise, through one owner-approved update (coordinate with the
     staging owner; staging mode does not self-update the service from agent deploys).

   A service that missed this refuses every update after the cut-over, with no in-service way out.

3. **The live rehearsal on staging 2 passed** ([below](#live-rehearsal-on-staging-2-required)).
   It is the first time the replaced-history path runs against real GitHub and a real service.
4. Announce a merge freeze on the maintenance channel. Pause triggers that merge or tag: the PR
   shepherd, the daily release, Dependabot. Let running tasks finish or park.
5. `main`'s tip has a green CI run (the script checks it).
6. Dry run, read-only, from a clean clone:

   ```bash
   scripts/deploy/fresh-root-cutover.sh plan
   ```

   It prints the archive tag, the new release tag and every open PR with base and head SHAs,
   saved to `.tmp/fresh-root/open-prs.tsv`.

## Allow the force-push, then put the protection back

`main` is protected by the repository ruleset **Main** (no deletion, no non-fast-forward
pushes, required check `Durable Object Workers`). With an admin token:

```bash
scripts/deploy/fresh-root-cutover.sh ruleset-open      # saves the ruleset, adds an admin bypass
# ... run the cut-over ...
scripts/deploy/fresh-root-cutover.sh ruleset-restore   # puts the saved ruleset back exactly
```

By hand instead: Settings → Rules → Rulesets → **Main** → Bypass list → add **Repository admin**
(always), save; afterwards remove it again. Check with
`gh api repos/raphaeltm/simple-agent-manager/rules/branches/main` that `non_fast_forward` and
`deletion` are listed.

## Cut over

```bash
scripts/deploy/fresh-root-cutover.sh run --confirm-rewrite-main=raphaeltm/simple-agent-manager
```

It refuses without that exact confirmation, or when the remote is not that repository. Then it:

1. pushes old `main` to `archive/pre-fresh-root-YYYY-MM` (`--archive-tag` to change it);
2. builds one root commit from old `main`'s tree (checked identical);
3. force-pushes it to `main` with `--force-with-lease` on the old tip, so a commit that landed in
   between is not lost;
4. tags it `vYYYY.MM.DD[.N]` and publishes it as the latest release, so installation services find
   a release on the new `main` at once;
5. prints the open PR list again.

Old CalVer tags keep naming old commits. Nothing is deleted.

## After

1. Restore the ruleset (above).
2. **Done in PR #3177.** In the same day, open a PR that deletes
   `.github/workflows/update-self-hosted.yml` and the fork-sync documentation in
   `apps/www/src/content/docs/docs/guides/self-hosting.mdx`. Not before: one self-hoster still
   uses them until he moves to the installer.
3. Each installation service's owner selects **Check for an update** and approves the one update
   across the replaced history. Staging services in staging mode keep taking agent deploys without
   it, but their owner updates use the same forward check, so approve it on them too. This is also the
   live check of the cut-over: the page must say **GitHub history was replaced**, the approval
   must appear under **Agent access**, and the update must complete. If the page shows **Update
   unavailable** instead, GitHub does not know the deployed commit (check the archive tag).
4. Agents re-create the open PRs from `open-prs.tsv` (its titles are untrusted text): apply `git diff <base_sha> <head_sha>` onto
   the new `main` (the trees match outside removed paths), open the new PR, and close the old one
   with a link to it.
5. Unpause the triggers. The next daily release is an ordinary forward release.
6. Optionally ask GitHub Support to purge unreachable objects (old PR refs keep them alive).

## Roll back

Use this if the new `main` cannot be made to build or deploy in the same window. The old history
is intact under the archive tag, so a rollback is the cut-over in reverse. Run it from the clone
that ran the cut-over, or pass the same `--state-dir` to both ruleset commands:

```bash
scripts/deploy/fresh-root-cutover.sh ruleset-open --state-dir <cut-over state dir>
# Keep the new root known to GitHub, so services can still detect the reverse replacement.
git push origin "<new-root-sha>:refs/tags/archive/fresh-root-attempt-YYYY-MM-DD"
git fetch origin "refs/tags/archive/pre-fresh-root-YYYY-MM:refs/tags/archive/pre-fresh-root-YYYY-MM"
git push --force-with-lease=main:<new-root-sha> origin "archive/pre-fresh-root-YYYY-MM^{commit}:refs/heads/main"
scripts/deploy/fresh-root-cutover.sh ruleset-restore --state-dir <cut-over state dir>
# Publish a release on the restored tip whose CalVer tag is higher than the cut-over's tag.
gh release create vYYYY.MM.DD.<N+1> --target "<restored main sha>" --latest --notes "Rollback of the history restart"
```

- **Use the lease.** `--force-with-lease` on the new root makes the push fail if anything landed
  on the new `main` in the meantime. Decide about that commit before retrying.
- **The release must be a higher tag.** Installation services on the Daily channel pick the highest
  CalVer **tag** (`pickRelease` in `apps/installer/src/service/release-channels.ts` reads tags over
  git and ignores GitHub's "latest" marker). Edge and Versioned follow other refs and are not
  affected by the cut-over's tag. Re-marking the previous release as latest does nothing: the cut-over's
  tag on the new root would stay the highest. Leave that tag in place, since it and the
  `archive/fresh-root-attempt-*` tag keep the new root known to GitHub.
- **Services.** An installation service that already approved the update across the replaced
  history now sees the same situation in reverse: its deployed commit (the new root) shares no
  history with the restored `main`. Its owner approves the one "GitHub history was replaced"
  update to the rollback release. Services that never updated after the cut-over see an ordinary
  forward update.
- **Production.** Production updates through its installation service, so the **Services** step
  above covers it. Do not run **Deploy Production** as part of a rollback: it would deploy over the
  same state the service owns.

## Live rehearsal on staging 2 (required)

A replaced history can be reproduced without rewriting `main`: an orphan commit on a throwaway
branch shares no history with `main`, and GitHub's compare of the two answers the same 404 "No
common ancestor" the real cut-over produces. Scheduled with Raphaël, who owns steps c and d; the
staging owner (task 01M9EDM2BDMJGBGPHPS9NXJTKK) coordinates staging 2.

a. **Service code.** Staging 2's service updates itself to a release containing PR #3127, through
one owner-approved update, and its page shows the service update succeeded.
b. **Deploy an orphan root.** An agent builds a single root commit from `main`'s tree exactly as
the script does (`git commit-tree "$(git rev-parse origin/main^{tree})" -m "rehearsal root"`),
pushes it to GitHub as `rehearsal/fresh-root` and to staging 2's internal repo as an `agent/...`
branch, and deploys it with staging mode on (`scripts/deploy/staging-service.mjs deploy`).
The deployed commit becomes the service's last successful commit (`jobs.ts`, `recordSuccess`).
This also proves a history-free tree builds and deploys through the installer (content-hash VM
agent release, no history).
c. **Refusal.** Raphaël turns staging mode off and selects **Check for an update**. Expected:
**GitHub history was replaced**, because:

- the internal repo's log of the latest release does not reach the orphan;
- GitHub's compare answers 404;
- the release is on GitHub `main`;
- GitHub knows the orphan through the throwaway branch (`history-replaced.ts`).

An agent deploy of a `main` commit is refused with `HISTORY_REPLACED`. The internal `main` is
untouched, because the orphan sits on an `agent/...` branch, so the `MAIN_REWRITTEN` check
passes first.
d. **Approval.** Raphaël approves the update to the latest release. It builds and deploys; the
approval is listed under **Agent access**. The next update check is an ordinary forward check
(**You are up to date**, or **Review your update** for a newer release).
e. **Restore.** Staging mode back on; delete `rehearsal/fresh-root` on GitHub and the `agent/...`
branch in the internal repo.

If step c shows anything else, stop: the cut-over would strand every service the same way.

## Local rehearsal

`apps/installer/tests/history-restart-rehearsal.test.ts` runs the script on throwaway local
repositories and then updates the real service code across the result, staging mode off: the
refusal, the owner's approval, a successful update and the forward-only order afterwards.
