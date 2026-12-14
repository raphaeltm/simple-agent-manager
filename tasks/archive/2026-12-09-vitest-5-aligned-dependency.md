# Align original Vitest 5 dependency upgrade

## Problem and research

Original PR3081 upgrades runner4.1.5→5.1.2 while retaining coverage4.1.7 and Workers pool0.17.0/runner+snapshot4.1.5. Exacthead d5bc9860c0fd56043bd42189ab47f1d808dd5ddb has41checks/17failures and two bindingP1s. Frozeninstall passes but actual local tailcoverage fails with coveragepayload mismatch, Workers fail beforecollection (Unexpected identifier file), and sharedbenchmarks fail bench is not a function. Do not force peers or weaken gates.

Official documentation: https://developers.cloudflare.com/workers/testing/vitest-integration/migration-guides/migrate-to-vitest-plugin/ and https://developers.cloudflare.com/workers/testing/vitest-integration/write-your-first-test/ document renamedplugin supporting5 from1.4.0; latest1.11.1 peers4.1/5 and stableMiniflare5.20261207.1. Earliest1.4 usesalphaMiniflare; preferstablecurrent. https://vitest.dev/guide/migration/ documents contextbenchmark API/coverage/reporting/mockdefaults. ExistingCodSpeed6.1.0 supports5, including dedicatedV5provider. IndependentCloudflare assessment recommends bounded migration before closure; existingIdea01M7M219V6Y2JGTCN8EFJ4EWPM updated, no duplicateimplementationdispatch.

## Scope and acceptance

- [x] Preserve originalbranch/history, explicitassignment+ownedassociation; normalmainmergeonly.
- [x] Read nearestAGENTS/relevant rules; officialcurrentcompatibility; reproduce original failures.
- [x] Aligncoverage5.1.2 and renameWorkersplugin1.11.1; declare exactalignedMiniflaredevdependency for directnativefixtures.
- [x] Use typedconvertV4MiniflareOptions around all3 existingnativeoptionobjects, preservingbinding/storage/isolation/outbound/cleanupsemantics.
- [x] Migrate allfive existingbenchmarks to contextbench API with unchanged workloadinputs and CodSpeedintegration.
- [x] Verify lock stays scoped and targetVitest/runner/snapshot/coverage graph aligned; frozeninstall.
- [x] Existing local coverage/unit/Workers/nativeSAM/hostedGit/SMTP/bench suites; lint/typecheck/build, preserve meaningfulcoverage and assertions.
- [x] Independent Cloudflare specialist and completion review; address allfindings and durablePRtable.
- [x] ReplybothactualP1s and anynewfindings; requestCodeRabbitonce atmaterialready via trustedlabel/workflow; recordoutcome.
- [x] CurrentfullCI, actualhostedCodSpeed simulationcollection/upload; applicableconfig/testtoolstagingruntimegateclassification withreview.
- [x] FreshfullGitHub+allassociations/owners/queuedduplicates/channel/releaseleasesbeforepush/merge.
- [x] Normalmergeoriginalwhenallgatescomplete; actualrelease/basicproductionsmoke asapplicable; preservebranch/cleanup/report.
      No productioncode/VM behavior/UIchanges intended. No manualproductiondeploy/retryauthority; no newsecrets/deploymechanisms/securityorpeerbypass. Testtool-only scope requires real localworkerd fixtureproof; no appstaging/VM/UIclaim without applicablegateassessment.

## Verification and adjacent test-tool compatibility

Frozen install/targetgraph PASS; no unrelated directproductionversionbumps. LocalnativeSAM+SMTP73PASS/HostedGit43PASS; tailcoverage30PASS98.71statements100lines; fivebenchworkloadsPASS under2contextgroups preservinghistoricalCodSpeedURIs (completionreviewcaughtduplicateIDs). Roottypecheck38tasksPASS/build19PASS; rootlint3importsorterrorsfixed/APIlintPASS+other22tasksPASS. Gitleaks8.30.1verifiedofficialchecksum/currenttree48reviewed0newPASS; no-secretreadback360files71511lines0findings.
Vitest5blobdefaultmoves.vitest-reports→.vitest/blob: CIupload/download/countguards+wiringtests migrated, exactshard/merge/partialthresholdnegativeproof13PASS. Generatedignoredmarketingchunksfromownbuild pollutedsourcegraphscan; removedonlyownignoreduntrackedchunks, existingselection73PASS. No suitefilter/gateweakened. NewdefaultclearMocks clearedmodule-lifetimeMermaidinitspyhistory; file-localclearMocksfalsepreservesexistingcross-testassertion, focused5PASS andfullweb444filesPASS; noUIsurface/productchange.
Newpluginprewarmtransportloggedrepeated1009 onfullWorkers; supportedfsModuleCachefalse(defaulttrueinVitest5)avoidedtransportfailure whiletestsprogressed; exactoversizedpayloadnotmeasured. Threepoolconfigsdisablethiscacheonly; no message/isolation/threshold/concurrencylimitincrease. Test-onlyinspectorstubflag3configs enablesVitest5importatoldcompatdate, productionconfiguntouched.
FullWorkers thenidentifiedoneD1testproxyprivatefieldreceiverfailureleakinginto18latercases; delegatedfunctionsboundtooriginaltargetandDBrestoredfinally. Firstpatchmissedbindingcaughtbybothlocalreviewers, correctedbeforepush. Storageprobe3MiBno longerexceedsdocumented8MBlimit;9MiBprobe retainsactualerror/read/deleteassertions. Focused110cases PASS. Full API coverage PASS: 1221 test files, 19107 tests, coverage 78.76% statements/72.38% branches/82.66% functions/80.46% lines. The first full default Workers run was stopped incomplete after CI exposed additional fixture issues; final rerun remains required. Both actual P1 threads have evidence replies; independent Cloudflare and completion reviews PASS. CodeRabbit requested once through trusted label; request workflow failed at startup, ending best effort immediately. No retrigger or waiver. Actual hosted CodSpeed simulation collected all five historical identifiers and uploaded performance data through existing OIDC; run 48325086795 PASS. Current CI still has pending jobs and two investigated gate failures: newly direct Cloudflare dependencies need supplier/necessity evidence, and PR-range Gitleaks classifies the original public commit identifier on line 5 as a token after the sourcegraph keyword activates its hex rule. Added the required two dependency evidence records and one independently reviewed, exact expiring code-identifier digest; no broad ignore or scanner change. Both scan modes and final current CI remain required before merge.

CI follow-up: archive write profiling now owns source/target alarms through the existing pauseAlarms helper before setup, preventing unrelated background cleanup from changing the measured fixture. Real coordinator publication, exact readback, reset recovery and write snapshots remain asserted. Wake activation seeds a future alarm explicitly instead of comparing two already-due millisecond timestamps. A private query-plan probe showed indexed working-state and ACP lookups with bloom filters for the unchanged UPDATE; current runtime reads drop from 8 to 7, with unchanged SQL and writes in all four snapshots. Preserve the existing read budget below 30 and meter-equality assertions, and additionally verify the actual working session remains prompting with refreshed work time. Temporary query-plan probes are removed.

Refresh assertion review finding addressed: seed the working-session timestamp 1000ms old before EACH measured steady/user ingest, then assert real state refresh after EACH trigger. A surgical local negative mutation retained the UPDATE and its bindings while leaving work_at unchanged; the new assertion failed on the stale timestamp. Restored source passes the focused test. Existing 25 supplier/secret-policy tests PASS.

## Reconciliation (2026-12-14)

Archived by the weekly queue reconciliation. #3081 merged on 2026-12-09 through the required merge gate, and every Deploy Production run on `main` since then has succeeded (latest checked: run 49214332731 on `dcfc956cf`). 4 stale unchecked item(s) were ticked on that basis; their staging, review and release evidence is in #3081's description and comments, not re-run here.
