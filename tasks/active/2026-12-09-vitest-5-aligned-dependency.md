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
- [ ] Existing local coverage/unit/Workers/nativeSAM/hostedGit/SMTP/bench suites; lint/typecheck/build, preserve meaningfulcoverage and assertions.
- [ ] Independent Cloudflare specialist and completion review; address allfindings and durablePRtable.
- [ ] ReplybothactualP1s and anynewfindings; requestCodeRabbitonce atmaterialready via trustedlabel/workflow; recordoutcome.
- [ ] CurrentfullCI, actualhostedCodSpeed simulationcollection/upload; applicableconfig/testtoolstagingruntimegateclassification withreview.
- [ ] FreshfullGitHub+allassociations/owners/queuedduplicates/channel/releaseleasesbeforepush/merge.
- [ ] Normalmergeoriginalwhenallgatescomplete; actualrelease/basicproductionsmoke asapplicable; preservebranch/cleanup/report.
      No productioncode/VM behavior/UIchanges intended. No manualproductiondeploy/retryauthority; no newsecrets/deploymechanisms/securityorpeerbypass. Testtool-only scope requires real localworkerd fixtureproof; no appstaging/VM/UIclaim without applicablegateassessment.

## Verification and adjacent test-tool compatibility

Frozen install/targetgraph PASS; no unrelated directproductionversionbumps. LocalnativeSAM+SMTP73PASS/HostedGit43PASS; tailcoverage30PASS98.71statements100lines; fivebenchworkloadsPASS under2contextgroups preservinghistoricalCodSpeedURIs (completionreviewcaughtduplicateIDs). Roottypecheck38tasksPASS/build19PASS; rootlint3importsorterrorsfixed/APIlintPASS+other22tasksPASS. Gitleaks8.30.1verifiedofficialchecksum/currenttree48reviewed0newPASS; no-secretreadback360files71511lines0findings.
Vitest5blobdefaultmoves.vitest-reports→.vitest/blob: CIupload/download/countguards+wiringtests migrated, exactshard/merge/partialthresholdnegativeproof13PASS. Generatedignoredmarketingchunksfromownbuild pollutedsourcegraphscan; removedonlyownignoreduntrackedchunks, existingselection73PASS. No suitefilter/gateweakened. NewdefaultclearMocks clearedmodule-lifetimeMermaidinitspyhistory; file-localclearMocksfalsepreservesexistingcross-testassertion, focused5PASS andfullweb444filesPASS; noUIsurface/productchange.
Newpluginprewarmtransportloggedrepeated1009 onfullWorkers; supportedfsModuleCachefalse(defaulttrueinVitest5)avoidedtransportfailure whiletestsprogressed; exactoversizedpayloadnotmeasured. Threepoolconfigsdisablethiscacheonly; no message/isolation/threshold/concurrencylimitincrease. Test-onlyinspectorstubflag3configs enablesVitest5importatoldcompatdate, productionconfiguntouched.
FullWorkers thenidentifiedoneD1testproxyprivatefieldreceiverfailureleakinginto18latercases; delegatedfunctionsboundtooriginaltargetandDBrestoredfinally. Firstpatchmissedbindingcaughtbybothlocalreviewers, correctedbeforepush. Storageprobe3MiBno longerexceedsdocumented8MBlimit;9MiBprobe retainsactualerror/read/deleteassertions. Focused110casesunderverification; fullWorkers/defaultcommandrerunrequired. APIcoverageandfullWorkersstillpending; no merge/CodeRabbitrequest/currentCIclaimyet.
