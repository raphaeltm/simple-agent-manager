# Complete original JWT 5.4 dependency PR #3077

Assigned SAM task: 01M9C2ACY0M7JQ6ZD1JEM33M6W. Original PR: https://github.com/raphaeltm/simple-agent-manager/pull/3077. Preserve its branch/history; no force push. Part of a serial dependency batch, after retained release owners #3060 and #3001.

## Research and preflight

Classification: external-api-change, security-sensitive-change, infra-change. Upstream https://github.com/golang-jwt/jwt/releases/tag/v5.4.0 tightens compact-token CR/LF parsing, MapClaims epoch expiration and invalid audience types. SAM uses typed Claims embedded RegisteredClaims in its one production ParseWithClaims call (internal/auth/jwt.go); MapClaims usages elsewhere are test signers. Control-plane jose signers produce compact RS256 tokens with finite future expiration and string/array audiences. No changed public SAM API or configuration. No new runtime values or privilege changes.

## Checklist and acceptance criteria

- [x] Reconcile complete original GitHub evidence, all association pages, exact URL/branch active owners, linked tasks, queued/delegated duplicates; associate original.
- [x] Inspect official upstream changes and all SAM parser callers; preserve allowed algorithms, issuer/audience/workspace/node binding and JWKS transport.
- [x] Add real SAM-validator compatibility controls: valid string/array audience accepted; zero expiration and malformed audience refused; CR/LF in every compact-token segment refused.
- [x] Prove the line-break test discriminates against 5.3.1, then passes 5.4.0. Separate temporary modfile against 5.3.1 fails exactly signature CR/LF/CRLF; 5.4.0 auth race suite passes. Header/payload controls remain rejected through signature validation on the old version; all nine controls are rejected by the new parser.
- [ ] Run full local Go race suite, vet/build/module verification and targeted compatibility tests on final candidate.
- [ ] Independent Go, security and task-completion review; resolve findings, record durable Specialist Review Evidence on original PR.
- [ ] Request CodeRabbit once at materially ready state and record outcome; reconcile full current CI and all actual feedback.
- [ ] Normal leased staging deployment; verify exact agent release on a fresh VM, heartbeat, WSS/PTY and cleanup; release lease.
- [ ] Fresh ownership/GitHub/release audit, serial merge of original, observe actual deployment/basic production smoke or route manual-release dependency through existing migration owner.

Remaining release checks are deliberately unchecked until supported by actual evidence. No broad application change is intended. Existing CI and local token tests do not substitute for fresh-VM live proof.
