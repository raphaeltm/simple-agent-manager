# Match staging evidence to the change

The staging queue includes changes a deployed installation cannot exercise.
Secret Scan already exempts some Markdown. The required Durable Object Workers
job accepts skipped suites, so it must also check the jobs selected as proof.

Security-sensitive CI logic and documentation. No application changes.
Secret Scan selects evidence from immutable Git objects. The required gate
checks the selected jobs in this run. An accepted video record creates a
fingerprint artifact. A later run may read it through GitHub Actions and
check each intervening commit. Missing, stale or concurrent incomplete
uploads cannot authorize reuse. Exercise this with real Git and stubbed HTTP.

- [x] Derive all proof from both sides of the PR diff. Require the exact-head
      video for runtime changes and uncertain inputs. Ignore labels and claims.
- [x] Verify documentation checks and successful changed suites or CI jobs
      in the same ready run. Reject missing or skipped proof.
- [x] Exercise the event entry point with mixed, renamed, disguised and
      deployment changes. Remove guards individually and verify red tests.
- [x] Check reuse after docs, tests and task notes. Reject changes to a
      verified record, unrelated commits, merges and runtime reversions.
- [x] Align rules 02 and 13, full references, /do, template and video guide.
      Run the context budget, quality checks and independent specialist review.
Live verification for the gate change remains a merge condition on #3388.
See the PR for its current staging video, CI and review status.

## Evidence

Through #3348, 12 of 100 PRs qualified. Five earlier video records preceded
test or task commits. See scripts/quality/README.md. Removing the unknown
path, deletion, Markdown extension, workflow, symlink, quarantine and
successful-job checks separately failed the corresponding event or gate test.
Removing the merge, policy, intervening commit, artifact SHA, PR identity,
workflow and fingerprint checks individually also failed their assertions.
Lint, typecheck, build, instruction budget and secret checks passed. The API
capacity test missed its time budget under load and passed in isolation.

No visual exemption. None of the 100 was limited to literal alignment,
spacing or color changes in app CSS or JSX. Any future proposal would need
rule 17 screenshots, interaction checks and independent review.
