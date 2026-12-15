# CI ordering followups after the main blockers

The four main failures from 2026-12-15 are handled first in PR #3140. These independent fixture contracts need their own controlled reproductions and validation in a second PR.

- [ ] `deployment_lifecycle_test.go`: replace the 50ms HTTP-start assumption with a barrier-controlled cancellation boundary while retaining bounded reconciliation coverage. SAM idea 01M9BPEQJR89KX23WH2JHH4P9M.
- [ ] `node-lifecycle-do.test.ts`: capture/drain owned waitUntil work and suppress owned automatic alarms; preserve tests that prove alarm returns before deferred deletion. SAM idea 01M9C5KRZ7XMHFSMKB3TQ80SKV.
- [ ] `project-data-ensure-request-context.test.ts`: prove why attempt map disappears, retain separate request lifetimes and independent fixture timeout. Existing backlog 2026-12-08-request-context-integration-missing-attempt-flake.md.
- [ ] Each change needs discrimination mutations and repeated suites under load, local specialist review, PR/CI/CodeRabbit gates, and main CI/deploy confirmation after merge.
- [ ] Link PR to both SAM ideas, then complete each only after merge; archive the request-context backlog only when fixed.

Do not change product behavior or weaken assertions to make a fixture green. A product defect requires either product fix with staging or a report to the coordinator.
