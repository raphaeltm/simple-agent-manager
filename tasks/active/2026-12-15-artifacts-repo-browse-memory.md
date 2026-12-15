# Bound Artifacts repository browsing memory

## Problem
Five production tree/compare requests on 2026-12-09 exceeded Worker memory and returned 503. Tracking idea: 01M9SY3RCT930NY5DX94B9A6NW; Library health-report-2026-12-14.md.

## Research and preflight
Classes: business-logic-change, cross-component-change, public-surface-change.
Real route -> resolveRepoBrowser -> ArtifactsRepoBrowser -> isomorphic-git HTTP -> MemoryFS -> walk/readBlob -> diff -> JSON -> Files/compare UI.
Local workerd, real routes, 48 MiB random blobs: tree downloads 50,357,168 bytes, sampled heap 11,866,168 + backing 153,712,765 bytes; compare downloads 100,714,291, heap 9,720,624 + backing 304,705,544. Local workerd does not enforce production's 128 MiB memory ceiling; returning 200 here is not evidence that production fits. No production stress.
Native Artifacts now has log/readTree/readBlob; readTree returns an unpaginated array (up to 100k children), and the self-host backend implements only Git. Evaluate these against bounded transport on the existing path before choosing implementation. Compression ratio and concurrent requests must be bounded too; per-file caps after cloning are too late.

## Checklist
- [x] Read instructions, idea and production report; trace real routes and measure baseline.
- [x] Choose smallest complete pre-buffer bound, including decompression and concurrent work.
- [x] Add configurable DEFAULT_* bounds; state worst-case size/throughput.
- [x] Preserve normal tree/compare results, explicit refusal on budget overflow.
- [x] Real-route workerd normal/oversized controls; compressed and concurrent cases; delete guard once and prove red.
- [x] Check Files/compare error rendering and no secret/content diagnostics.
- [x] Lint, typecheck, tests, build; specialist review.
- [ ] Stage normal and large Artifacts project tree+compare; merge only after gates.
- [ ] Production deploy monitoring, health and bounded telemetry smoke.
- [ ] Add PR note to idea; complete only after production deploy; report coordinator.

## Acceptance and references
All seven criteria in dispatched task 01M9W4ZW2ZSFPMA9F8K0V6SWZ5 apply. Rules 39 (measure first), 62 (real trigger), 69 (runtime ceilings), 81 (outer bound), constitution XI. Never log credentials, URLs with secrets, or repository contents. Scratch measurements stay in .tmp, never committed.

## Implementation and local evidence
Existing common Git path retained: native readTree has no pagination/byte guard (100k immediate entries), and the self-host backend implements only Git. Pako1 is already isomorphic-git's inflater; preflight discards inflation chunks before Git can index/retain objects. A shared budget counts both refs, delta programs/results, objects, DAG-expanded paths, diff bytes/edits and filesystem copies. Sequential walks and one active operation/isolate bound overlap.413/408/429 fixed actionable responses; Files already renders errors ahead of empty states.

Defaults:4MiB transfer;8MiB expanded;1MiB/object;10kobjects/visits;4MiB aggregate UTF-16 paths;8MiB filesystem;128KiB aggregate diff input;512edits;1operation;15s. No queue or automatic retry. At the15s outer deadline, four completed/refused operations per minute per available isolate; memory-heavy work stays byte-bounded. Raising concurrency/byte settings together raises memory exposure.

Local workerd lacks hosted memory enforcement. Mandatory inspector sampling checks heap AND backing storage against80MiB, fails if unavailable.48MiB fixture bounded tree25,986,266bytes/~3.4s; compare30,614,558bytes/~3s; both413. Near-limit supported control:900KiB*2 random blobs, tree44,961,807bytes/188ms; compare48,504,274bytes/387ms with3,690,612wirebytes and full diff. Test fixture generator runs outside Worker; byte suite uses60s to isolate memory guards on loaded runners; separate metadata deadline tests500ms. No credentials/content in measurement output.

Guard-discrimination probe: bypass HTTP guard once ->4oversized tests failed (memory budget and compressed-object refusal); normal/concurrency3controls passed. Automatically restored.17budget tests,15real-route tests, real self-host pending-header cancellation test, near-limit controls and tree-DAG/diff refusal cases. Package165tests; focused API41tests. Full lint23tasks/typecheck38/build19pass. Full API run19,197tests passed and3failed:2import-graph policies classified the newly shared Pako1 scanner as selfhost-only; narrowly corrected with all-importer tracking and a mixed-import negative control. One unrelated archive-hash test hit5s under load. All3failure files reran successfully:56tests. Full ready-PR CI remains the release gate.

Local reviewers: Cloudflare/security PASS (27tests); test-completion/test-engineer PASS (22tests); constitution/env/docs PASS (forwarding and installer tests). All prior findings fixed, including metadata/headers/body cancellation, sampler liveness, DAG expansion, diff complexity and deployment forwarding.

PR:https://github.com/raphaeltm/simple-agent-manager/pull/3134. Tracking idea note posted; remains open until deployed. Staging and production gates pending.
