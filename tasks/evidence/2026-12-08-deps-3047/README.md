# PR3047 exact-head staging evidence — Dec8

Candidate: `9e442a5e2a66a0f1f8ac7c1be1bfde1616423fdc`.
[Deploy Staging48089055600](https://github.com/raphaeltm/simple-agent-manager/actions/runs/48089055600) SUCCESS. Cloudflare deployment job147562452672 verified the API Worker serving this commit at100% at15:28:22UTC; health and workflow smoke passed.

Supported authenticated library upload created one424-byte Markdown file in the existing test project. Actual persisted preview passed in realChromium at375x667 and1280x800: three valid diagrams, long labels, hostile HTML directive kept inert, one readable invalid-source fallback, no document or clipped horizontal overflow, no pageerror. Closing the native preview removed its temporary Mermaid body element. `results.json` contains the assertions. Screenshots were visually reviewed by primary and independent local reviewer `review3047_live`.

The extra red-bomb error SVG behind the preview is a pre-existing defect, independently reproduced with installedMermaid12.3 through the actual shared `renderMermaidSvg` function in Chromium. See `baseline.json` and screenshot; tracked by Idea01M9B59XX8RNY9F63WEFBAC6NP. No claim of perfect underlying invalid-state layout. No library fullscreen control exists; prior local evidence and current-head CI cover chat fullscreen separately.

## Outstanding authentication gate

Two broader browser runs at15:38–15:40UTC reached dashboard with auth/get-session200, then full-page projects navigation returned auth/get-session503. Direct authenticated API get-session returned200 afterward; independent direct library navigation authenticated200 and all preview APIs returned200. No root cause or baseline classification proved. The first direct Cloudflare request used a managed secret placeholder and returned401. Corrected managed secret execution succeeded: deployed-version metadata read200; bounded staging2 API session-related error classes15:30–15:44 returned no matching records (3 rows read). This does not classify the observed browser failure. No secret values were printed. These failed navigation attempts are not included as successes in `results.json`; that script's navigation loop is deliberately empty. Idea01M9B59XANXNBHJ2FHXEH1TYS3 records investigation and release condition.

## Independent final review

Verdict **WARN; final completion remains PENDING**. A research/checklist PASS; B dependency diff PASS; C criteria/verification WARN for unexplained navigation503; D UI inputs N/A; E resource selection N/A; F persisted library vertical slice PASS. UI changed rendering surfaces score4/5 each for hierarchy, interaction clarity, mobile usability, accessibility and consistency, with explicit pre-existing error artifact compromise. Review does not certify every authentication flow. No merge or known-incomplete evidence-job rerun.

Own fixture DELETE200, absence GET404, session signout200, private cookie file removed; see `cleanup.json`. No VM, workspace or project created. Normal staging lease release run48097575767 dispatched; task file records terminal release verification.

Scripts are preserved as executed for audit. They refer to ephemeral private authentication/fixture helpers excluded from this archive; no credentials included. They are not a new automated test suite or product change. Install browser dependencies locally through verified official packages if reproducing; never sudo/apt or publish auth data.

The original PR subsequently integrated actual merged main auth retry fix #3030 (70d3f748) normally, producing ac83012. This archive remains prior-head evidence; fresh CI/staging/browser gates are required.
