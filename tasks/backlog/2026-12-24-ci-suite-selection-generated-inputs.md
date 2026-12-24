# Avoid counting generated local files as CI suite inputs

Running the CI suite selection test in a used SAM workspace after the site
build found two false positives, for public-site and packages. The scanner
reported .codex/tmp/playwright-screenshots/x as an external read by website
and installer scripts, plus node_modules paths from generated website
Mermaid chunks. See scripts/quality/ci-suite-selection.test.ts and PR #3247.

- [ ] Reproduce after a local site build in a SAM workspace and compare with
      the same Git tree in a clean checkout.
- [ ] Exclude local-only outputs from the scan while keeping real tracked
      dependencies visible. Add a control for each case.
