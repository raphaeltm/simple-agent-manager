# Respect GitHub OAuth refresh rate limits

## Problem and scope

Repair task 01M9F93JPAT2GMT8APKBBQFMFF, canonical Idea 01M0SHQD30WXD6AF924R67KCJK.
PR3088's unchanged primary staging 24h/10 observability gate sees 30 GET /api/github/installations503s. PR3088–3091 remain with dependency owner01M9C2ACY0M7JQ6ZD1JEM33M6W. This repair does not implement the historical idea wishlist.

## Verified research / preflight

- Classification: external-api-change, cross-component-change, business-logic-change, security-sensitive-change, docs-sync-change.
- Modern CF Workers telemetry returns200: all24Dec10 failures05:14:32–05:17:42 and all6Dec9 failures20:53:56–20:54:13 paired with auth.github_oauth_refresh_failed upstream429. The exact GitHub rate-limit bucket and original headers are unknown. No outage or credential expiry inference.
- Actual primary observability D1 confirms30errors, same staging smoke user; last1796879862176, full aging cutoff2026-12-11T05:17:42.177Z. Never delete records, change threshold/window or claim aging is a fix.
- Live Worker100%f59f2f1f at80128a674b9698992b3e1e453e466b5bf747c2f2. NormalNode token-login200 then GETinstallations200/count2 at06:27 under own acquire-onlylease48487154311. No production lifecycle test.
- Data flow: routes/github-installations.ts requireAuth/requireApproved -> repo-hosting/github-user-access-token.ts -> requestLockedUserAccessToken -> GitHubUserAccessTokenLock -> better-auth-access-token.ts -> real BetterAuth getAccessToken -> auth.ts provider refresh hook -> repo-hosting/github-oauth-refresh.ts -> GitHub. Live identity/installations checks and sync occur only after a valid token.
- Existing mutex serializes refresh but immediately retries on each queued lookup after429. Actualrefresh hook is the narrowest place to honor cooldown: fresh valid tokens still work, and normal library authorization precedes the hook.
- Independent local cloudflare-specialist critique: typed safe timing + durable per-user cooldown, no blind short retry. Installations deadline15s; lock60s. No inline sleep/retry or timeout changes.
- GitHub primary docs: https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api and https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/refreshing-user-access-tokens . Honor Retry-After/reset; absent hints wait at least1minute. No provider response bodies persisted.
- Active26agents/exacttasksearch/openPRsearch reconciled; no competing repair. Assigned feature branch already exists; preserve environment-modified .codex/config.toml.

## Plan / acceptance

- [x] Typed sanitized429 failure with validated provider timing, safe fallback configurable through admin settings; no retries of401/403/other failures.
- [x] Durable per-user GitHub-only cooldown inside existing mutex at actualrefresh; queued callers/restarts honor it. Never cache or issue a stale token. Fresh/reconnected tokens bypass refresh naturally.
- [x] Propagate explicit safe retry timing through token-lock and installations response; all real errors remain logged.
- [x] Production-entry regression: real authenticated route, BetterAuth, token-lock, SQL and fake GitHub network; concurrent429, cooldown rollover/restart, fresh token, different user, invalid hints, persistent429,401/403, live denial controls.
- [x] Prove regression red before repair, then relevant library/caller tests and lint/typecheck/build.
- [x] Update affected public docs/contracts and record any deliberate scope exclusions.
- [x] Independent local security/domain/completion implementation review; durable PASS/ADDRESSED table.
- [x] DraftPR, ready/fullCI and one trusted CodeRabbit request; bind exacthead subscriptions + bounded fallback.
- [x] Leased staging exactcandidate + realauthenticated browser/path, cleanup/release.
- [ ] Normalmerge/automaticproductiondeploy/basichealth only; unchangedcanonicalgate actualresult/cutoff and owner notification.

## Reviews

| Reviewer        | Status    | Outcome                                                                                                         |
| --------------- | --------- | --------------------------------------------------------------------------------------------------------------- |
| domain research | PASS      | Recommends existingDO cooldown, no blind inline retry; originalheaders unknown.                                 |
| security        | ADDRESSED | Settings outage after429 now retains default cooldown;21entrycasesPASS.                                         |
| final domain    | ADDRESSED | Longproviderdelay retained;localcooldown surviveswritefailure;rowscontrolnonempty.                              |
| task completion | ADDRESSED | Independent implementation PASS; published API reference documents typed503/Retry-After; release gates pending. |

## Post-mortem

What broke: repeated unavailable installation discovery during upstream OAuth429.
Root: upstream rate-limit response is safely classified503 but no shared retry timing stops every queued lookup repeating the refresh.
Class: serialized failure amplification without backpressure.
Why missed: existing tests mock BetterAuth/isolated refresh and do not drive concurrent route requests through real refresh and rotation.
Process fix: production-entry regression pins the real trigger and negative controls; no new standing guidance needed because rules28/35/62/77 already require it.

## Validation checkpoint 06:44Z

21production-entry casesPASS;15libraryfiles148testsPASS;7existingAPIcallerfiles75testsPASS. Temporarily bypassing only beforeGitHubRefresh hook makes10casesFAIL/11negativecontrolsPASS, then restored. APItypecheckPASS;APIlint inprogress. FullAPIJSONsuite running. Validprovidertimestamps are never shortened; no timer stays alive until them. Solefallbacksetting60sdefault. Security/domainMEDIUMfindingsaddressed; completionreviewpending. Owninitialreadlease released48488322049SUCCESS; bothprimaryholder/queueempty06:34.

## Ready checkpoint 06:53Z

Repair PR https://github.com/raphaeltm/simple-agent-manager/pull/3101 at eadb5878b721252833307abe29e18c505455316b, ready. Independent domain/security implementation reviews PASS with findings ADDRESSED. CodeRabbit requested once via trusted label; startup_failure / skipped bot reply ends wait, no further trigger. Full CI running; lint found one added Prettier debt, fixing formatting. PR evidence wording/reviewer status corrected. Full API local JSON suite still running. Exact unchanged canonical threshold ages below10 at 2026-12-11T05:15:42.155Z, full30 age out05:17:42.177Z absent new errors; actual gate rerun still required.

## Staging checkpoint 07:49Z — release remains blocked

Head492d5603 fullCI48493331770/E2E48493331598/SonarPASS; leased primary deploy48494330373 ALLSUCCESS/12smokes. CF Worker492bb72b-1b86-49bd-b9d8-e8d5cf930596100% exactcommit verified. Canonical actualprimaryD1 default24h/10 rerun07:29:49 exit1 still30historical OAuth-wrapper errors. No records removed; original threshold/full-aging cutoffs above remain unchanged.

Authenticated browser login, direct installations, app dashboard/projects/settings/navigation and health succeeded, but baseline is NOTPASS: page requests produced four new pre-OAuth AUTH_UNAVAILABLE503s (installations1, credentials1, credentials/agent2)07:28:10–07:29:42. One correlated CF invocation wall189ms excludes attributing it to a five-second timeout without further evidence. Underlying cause remains unknown; this is not evidence of an OAuth cooldown regression, expired credentials or GitHub outage. All58 persisted settings row shapes valid, no auth deadline/attempt overrides, and neighboring lease owner confirms no UI/auth/VM writes during the burst. Own logout200/sessionnull/contextclosed; no VM fixtures; primary released early07:36:52 via48497044669 and next owner notified. No further live fixture bursts.

Minimal same-scope diagnostic needed because withAuthReadDeadline erased the only cause classification. New once-per-terminal-exhaustion warning contains only fixed failureKind, existing sanitized d1Category and numeric attempts/session-lookups. Auth response, retries, defaults and real error persistence remain unchanged. A real authenticated installations route with actual BetterAuth/settings cache and an injected eager native D1 failure reproduces the identical503 before OAuth; this is a local reproduction, not attribution of the live cause. The actual live diagnostic must be observed before any new repair is justified.

Diagnostic tests RED2 missing-log assertions/37 controlsPASS, then GREEN39PASS. Secret-bearing cause absent from diagnostic/response, no OAuth calls, nonempty installations retained. Deadline and recovered-success/401/403 controls covered. Changed lintPASS; typecheck pending at checkpoint. Current-head CI/staging/browser verification must be repeated after this diagnostic change; deployment alone is not a fix.

| Independent diagnostic review     | Result    | Evidence                                                                                                                     |
| --------------------------------- | --------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Security                          | PASS      | Fixed categories/counts only; no raw causes/identifiers; auth and retry behavior unchanged.                                  |
| Domain                            | PASS      | Real auth/cache failure reached before OAuth; diagnostic distinguishes eager configuration failure from deadline exhaustion. |
| Previous domain/security findings | ADDRESSED | Long provider delays, storage failure and settings outage controls retained.                                                 |
| Task completion                   | PASS      | Independent diagnostic implementation and final release-readiness review complete; production monitoring remains post-merge. |

## Final engineering checkpoint — December 11

Implementation is archived under the explicit end-to-end /do lifecycle (Phase4 task archive). This is not a claim that the post-merge release is complete: normal merge, actual automatic production deployment and basic health/version smoke remain required and are tracked in the durable PR body and SAM task until finished.

- At application revision `98bca20fa32a053081061cdbe060d548a6debc6d`, full CI run48498961222 and E2E run48498960723 passed. Local testing passed 19,164 cases, skipped eight and failed zero. Diagnostic and entry tests passed all39 cases. The final task record commit changes no application code.
- Independent security/domain/diagnostic completion reviews PASS/ADDRESSED; December11 independent final completion review checksA/B/C/E/F PASS, D N/A. No missing implementation or uncovered acceptance criterion. Current main2331e1739368bd11b4bd8684a5e0f3d9545972d8 merge-tree clean41a9ee28013579ada4f0ebdbf31d6118ff1b2426; intervening changes do not replace OAuth hook/token-lock contracts.
- Normal leased primary staging48508373615 SUCCESS/12smokes. CF Worker ae0eaf3e-a07f-489b-bbfd-8353a849576f100% exact98bca. Actual browser09:06:14–42 December10 PASS: login200, installations4x200/count2, dashboard/projects/settings/projectnav/health200; zero server/console/page errors; signout200/sessionnull/contextclosed. No forced429/expiry mutations or VM fixtures. Release48511400640 SUCCESS, holderNULL/queueempty verified.
- Actual unchanged canonical primaryobsD1 gate December11 05:30:58–59 UTC PASS, managedjob sx-7d6cb18655e3ca9bb544cc3521d6e4c8570661cda22b72e7c9f98725669935b3 exit0/no significant noise, original24h/10. Legacytelemetry403 unavailable. Historical errors retained; aging is not fix proof. Prior historical FAIL results above remain historical facts.
- Four pre-OAuth AUTH_UNAVAILABLE503s from07:28–29 December10 remain unattributed; minimal terminal diagnostics do not identify/fix their cause. Final baseline emitted none and no new matching persisted rows. Historical GitHub bucket/headers likewise unknown.
- CodeRabbit requested once at ready via trusted label; startup_failure/skipped outcome ended wait immediately. No retrigger or human waiver. Current Codex code review exact98bca completed/no findings; zero reviewthreads.
- Existing Idea01M0SHQD30WXD6AF924R67KCJK updated with root, repair, proof and actual gate. Original owner01M9C2ACY0M7JQ6ZD1JEM33M6W and maintenance.pr-shepherd notified; owner retains3088–3091. Release condition is repair merge plus actual automatic production/basic smoke, then owner's fresh dependency head/checks/comments/reviews reconciliation. No installer takeover, threshold/window changes, secret readback, unrelated credential rotation or production lifecycle test.

## Final record scanner correction

The new archived validation sentence triggered the generic key scanner on public test counts. Independent security review confirmed the captured content consisted only of counts and outcome words. The sentence now uses ordinary prose. One exact, expiring documented-example entry covers its already committed historical form through the existing reviewed-finding mechanism. Scanner policy, rules, defaults and prior baseline entries are unchanged; no history rewrite or blanket suppression.

Pinned, checksum-verified Gitleaks 8.30.1 in an isolated clean candidate worktree passed both modes: current tree (49 reviewed, zero new) and PR range (one reviewed, zero new). Existing scanner policy tests passed all39 cases, including changed-content and expiry rejection controls. Runtime-owned local configuration was excluded from candidate verification and never committed.
