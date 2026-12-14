# Complete original JWT 5.4 dependency PR #3077

Assigned SAM task: 01M9C2ACY0M7JQ6ZD1JEM33M6W. Original PR: https://github.com/raphaeltm/simple-agent-manager/pull/3077. Preserve its branch/history; no force push. Part of a serial dependency batch, after retained release owners #3060 and #3001.

## Research and preflight

Classification: external-api-change, security-sensitive-change, infra-change. Upstream https://github.com/golang-jwt/jwt/releases/tag/v5.4.0 tightens compact-token CR/LF parsing, MapClaims epoch expiration and invalid audience types. SAM uses typed Claims embedded RegisteredClaims in its one production ParseWithClaims call (internal/auth/jwt.go); MapClaims usages elsewhere are test signers. Control-plane jose signers produce compact RS256 tokens with finite future expiration and string/array audiences. No changed public SAM API or configuration. No new runtime values or privilege changes.

## Checklist and acceptance criteria

- [x] Reconcile complete original GitHub evidence, all association pages, exact URL/branch active owners, linked tasks, queued/delegated duplicates; associate original.
- [x] Inspect official upstream changes and all SAM parser callers; preserve allowed algorithms, issuer/audience/workspace/node binding and JWKS transport.
- [x] Add real SAM-validator compatibility controls: valid string/array audience accepted; zero expiration and malformed audience refused; CR/LF in every compact-token segment refused.
- [x] Prove the line-break test discriminates against 5.3.1, then passes 5.4.0. Separate temporary modfile against 5.3.1 fails exactly signature CR/LF/CRLF; 5.4.0 auth race suite passes. Header/payload controls remain rejected through signature validation on the old version; all nine controls are rejected by the new parser.
- [x] Run full local Go race suite, vet/build/module verification and targeted compatibility tests on final candidate.
- [x] Independent Go, security and task-completion review; resolve findings, record durable Specialist Review Evidence on original PR.
- [x] Request CodeRabbit once at materially ready state and record outcome; reconcile full current CI and all actual feedback.
- [x] Normal leased staging deployment; verify exact agent release on a fresh VM, heartbeat, WSS/PTY and cleanup; release lease.
- [x] Fresh ownership/GitHub/release audit, serial merge of original, observe actual deployment/basic production smoke or route manual-release dependency through existing migration owner.

Remaining release checks are deliberately unchecked until supported by actual evidence. No broad application change is intended. Existing CI and local token tests do not substitute for fresh-VM live proof.

## Completed verification evidence (2026-12-09)

- Candidate fe82a505e7b9a80d389c574f41f085ba897e08d6: Go 1.26.11 full race suite passed (31 tested packages; 3 without tests), vet/build/module verification passed. Two compatibility tests with fourteen subtests passed. The separate 5.3.1 modfile failed exactly the three signature CR/LF/CRLF controls.
- Independent local Go, security and completion reviews passed. The completion follow-up independently confirmed the scoped JWT runtime proof. Durable reviewer table and test details: https://github.com/raphaeltm/simple-agent-manager/pull/3077 . No production parser/configuration/privilege changes beyond the dependency.
- Full CI https://github.com/raphaeltm/simple-agent-manager/actions/runs/48196754305 attempt 2 passed; E2E 48196754229 and Sonar passed. Attempt 1 failed only the stale PR-body evidence gate, corrected before one failed-only rerun. CodeRabbit requested once through coderabbit-review at materially ready state: run 48196955131 startup_failure; later Review skipped. Best effort ended, no retrigger or waiver.
- Normal leased staging2 deployment https://github.com/raphaeltm/simple-agent-manager/actions/runs/48197870150 passed rollout, exact Worker and binary checks, 12 smoke checks and one optional skip. The resolver identifies production VM binary 7adca9aa908aa7cb7a64258c5fe65ff2acd4b333; test/task-only commits do not rotate it.
- A fresh default-sized GCP VM provisioned through a message-only task fixture, without runtime/profile/provider/location/resource overrides. Node 01M9C65KAZTM1W66ZH81FSKH1M reported that exact binary and a persisted healthy heartbeat at 01:22:58.844 UTC. Native Chromium WSS obtained a PTY session frame and real shell output from a split marker at 01:23:39. Fixture job sx-db217a8fdc6343c090ea793e45ae5984f118a3ef41d848eeb3b678b4ddbab6dd exited 0 at 01:24:24.
- The default agent prompt itself FAILED: OpenCode model_provider_credential_missing, agent_key_fetch, at 01:23:37. This is separate from the successful JWT heartbeat/WSS/PTY proof. Existing operator inbox ask:01M9C770627G5G1H5HBPX0A3JN tracks choosing the intended default with an existing authorized credential; no credential/runtime override or new spend was introduced.
- Application cleanup passed: stop 200, terminal task, own workspace/node/project GET 404, two inventory reconciliations, final nodes zero and sign-out 200. No independent provider-inventory claim. Normal lease release https://github.com/raphaeltm/simple-agent-manager/actions/runs/48205496971 succeeded. An earlier read-only auth session was confirmed expired using only creation/expiry metadata; no revoke-permission bypass or secret readback.
- Canonical pnpm quality:observability-noise PASSED at 09:40:42–44 UTC with unchanged 24-hour window and threshold 10. D1 repeated-error/severity queries ran successfully; Workers Telemetry remained unavailable (403). Job sx-cf5b15f79e8e1d11cad1a688b7568e868a37d5dc9340d0bdccfeb311735b9286 exited 0. Earlier failure on eleven predeployment historical session 503s is retained in Idea 01M9B59XANXNBHJ2FHXEH1TYS3; no gate/window/threshold waiver. The later fixture credential error is separately recorded above.

## Remaining release phase

This evidence update changes only this task record; implementation and staged binary are unchanged. Reconcile current full CI and all feedback after pushing this commit, then obtain final completion review. Keep this task active until the original merges and the actual automatic deployment/basic production smoke is observed. No manual production deployment is authorized; route a real manual release decision through the existing migration owner. Main 83c419b335defdbddc72b4b3ffbd3536a954f69f has an unrelated five-second self-host analytics import-graph test timeout in CI 48247185015; it is recorded without taking over that work or claiming its skipped production wrapper shipped.

## Reconciliation (2026-12-14)

Archived by the weekly queue reconciliation. #3077 merged on 2026-12-09 through the required merge gate, and production deploys followed. One Deploy Production run in the window failed: 48294751516 (2026-12-09 11:46Z, step "Resolve container images", on #3078's merge `d4ce01d55`). Run 48306218406 on `3819ed53b` succeeded about an hour later and superseded it. Every other non-skipped run through 49214332731 on `dcfc956cf` succeeded. 1 stale unchecked item(s) were ticked on that basis; their staging, review and release evidence is in #3077's description and comments, not re-run here.
