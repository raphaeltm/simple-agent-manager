# Match staging evidence to the change

The staging queue includes changes a deployed installation cannot exercise.
Secret Scan already exempts some Markdown. The required Durable Object Workers
job accepts skipped suites, so it must also check the jobs selected as proof.

Security-sensitive CI logic and documentation. No runtime or API change.
Use behavioral tests for a pure decision on immutable git objects and the
results of a single run. No persisted state or competing writers.

- [ ] Derive all proof from both sides of the PR diff. Require the exact-head
      video for runtime changes and uncertain inputs. Ignore labels and claims.
- [ ] Verify documentation checks and successful changed suites or CI jobs
      in the same ready run. Reject missing or skipped proof.
- [ ] Exercise the event entry point with mixed, renamed, disguised and
      deployment changes. Remove guards individually and verify red tests.
- [ ] Align rules 02 and 13, full references, /do, template and video guide.
      Run the context budget, quality checks and independent specialist review.
- [ ] Record the live staging proof for this gate change on the PR.
