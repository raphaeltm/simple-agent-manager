# Per-dispatch run overrides prototype

Deliver a draft PR for owner review. Do not mark ready, merge, or deploy production.

## Problem and research

Agents can select profiles but cannot independently choose model, effort or an account.
Existing browser starts already use `resolveTaskAgentOverrides` and
`validateRunAgentConfiguration`; `tasks.agent_configuration_id` feeds the CC run tier,
boot attribution and refresh. Reuse these implementations. Compute credential attribution
is distinct from the launching user who owns agent accounts.

## Preflight

Classes: business-logic-change, cross-component-change, public-surface-change,
security-sensitive-change, docs-sync-change. No external API or new dependencies.
Read rules 11, 28, 41, 51, 63 and relevant retained incident lessons. Verification depth:
transition table and real SQL behavioral tests; existing refresh CAS remains unchanged,
no new concurrent claim/rotation protocol. Reassess if introducing one.

| Event                                                    | Guard / expected result                                                        |
| -------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Dispatch explicit run fields                             | Explicit > skill > profile > project; validate before insert                   |
| Dispatch own compatible active account                   | Store configuration id; boot records exact reference                           |
| Dispatch missing/foreign/inactive/wrong-provider account | Refuse before effects; no fallback                                             |
| Dispatch child without account                           | Resolve child's profile/project/user; no parent account inheritance            |
| Retry same task                                          | Preserve account unless explicitly replaced; revalidate                        |
| Sleep/wake                                               | Preserve account and settings through recovery; refresh exact seeded reference |
| Discovery                                                | Only launching user's account metadata and usage, no secret-bearing references |

## Implementation checklist

- [ ] Shared validated run-settings resolver and dispatch schema, including prompt addition
- [ ] MCP VM and Instant dispatch use shared settings and validated account before effects
- [ ] SAM dispatch and retry support overrides or explicitly refuse unsupported settings
- [ ] Scheduled starts support overrides or explicitly refuse unsupported fields with reason
- [ ] Account discovery with provider/kind/usage/profile attachments
- [ ] Actual run settings/account and override provenance visible in task reads
- [ ] Preserve settings/account on retry and sleep/wake; no new child account inheritance
- [ ] Real SQL attack/control tests and surgical guard discrimination
- [ ] Dispatch entry-point tests assert started-session inputs
- [ ] Real boot → stored reference → refresh test on SQL
- [ ] Tool descriptions, API reference and public docs in same PR
- [ ] Local quality checks and specialist review
- [ ] Staging dispatch with model/effort/account different from profile, stored-data proof and annotated MP4
- [ ] Draft PR lists done/not done/open questions; report coordinator

## Security and prototype boundaries

No overrides for GitHub access/policies, tool scopes, ownership, secrets, or parent authority.
Permission mode remains excluded pending owner decision. maxTurns is explicitly refused:
the existing runtime does not enforce the profile field. Model entitlement for subscription
accounts cannot always be known before provider execution; document this limitation.

## Evidence

Pending implementation and verification. Staging reserved; local workflow state holds queue/wake data.
