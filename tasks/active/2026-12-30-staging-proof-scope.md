# Use the checks that exercise quality tests and public docs

A replay of #3402 returned no CI proof for deploy-reusable-workflow.test.ts.
Validate Deploy Scripts selects that path and runs the quality Vitest suite.
The VM agent filter and its regression test belong to #3406. Keep arbitrary
workflow commands on staging because their effects cannot be inferred from
a job name or successful exit.

A public documentation edit after a recorded commit also forces staging.
Astro accepts executable MDX alongside prose. Reuse must still verify the
original receipt and each Git transition. No new state or concurrent writer.

| Starting point             | Next diff                            | Required evidence           |
| -------------------------- | ------------------------------------ | --------------------------- |
| New PR or valid receipt    | Selected quality test                | Passing suite in this run   |
| Valid receipt              | Public prose only                    | Both site jobs plus receipt |
| Valid receipt              | Runtime edit, even if reverted later | New recording               |
| Missing or expired receipt | Runtime PR followed by prose         | New recording               |

- [x] Keep Code Quality mappings and recognize quality tests selected by
      Validate Deploy Scripts. Verify selection against the real workflow.
- [x] Accept public content prose with both site checks. Retain the recording
      requirement for code, config, components and uncertain changes.
- [x] Drive the CLI with Git and receipt fixtures, including #3402, a non-test
      neighbor, docs with embedded code, and intervening edits. Remove guards
      one at a time to confirm failures.
- [x] Sync rules 02 and 13, full references, /do, PR template and staging-video.md.
- [ ] Validate the instruction budget, local checks and independent reviews.
      Record staging and CI evidence in the PR before merge.
