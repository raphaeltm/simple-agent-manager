# Stabilize web unit tests under concurrent validation

## Evidence

While validating an API-only storage fix, two full repository test runs with
`pnpm exec turbo run test --concurrency=2` failed in unchanged web tests. The first
failed to find the Stop control in `workspace-linked-chat-stop.test.tsx`; that
file immediately passed all eight tests in isolation. The second hit five-second
timeouts in `inbox-batch.test.tsx` and other web tests. No app UI source changed.

These observations suggest timing/resource sensitivity; they do not establish
a product regression. Sequential package validation is the current recovery.

## Acceptance

- [ ] Reproduce the full-suite failure with recorded worker/CPU settings and identify
      whether waits, shared state or resource contention cause it.
- [ ] Fix the real trigger without masking assertions or broadly raising timeouts.
- [ ] Prove the relevant tests and the whole web suite pass under the supported
      bounded CI/local execution settings.
