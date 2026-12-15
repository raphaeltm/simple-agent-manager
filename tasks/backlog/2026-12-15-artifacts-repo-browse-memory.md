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
- [ ] Choose smallest complete pre-buffer bound, including decompression and concurrent work.
- [ ] Add configurable DEFAULT_* bounds; state worst-case size/throughput.
- [ ] Preserve normal tree/compare results, explicit refusal on budget overflow.
- [ ] Real-route workerd normal/oversized controls; compressed and concurrent cases; delete guard once and prove red.
- [ ] Check Files/compare error rendering and no secret/content diagnostics.
- [ ] Lint, typecheck, tests, build; specialist review.
- [ ] Stage normal and large Artifacts project tree+compare; merge only after gates.
- [ ] Production deploy monitoring, health and bounded telemetry smoke.
- [ ] Add PR note to idea; complete only after production deploy; report coordinator.

## Acceptance and references
All seven criteria in dispatched task 01M9W4ZW2ZSFPMA9F8K0V6SWZ5 apply. Rules 39 (measure first), 62 (real trigger), 69 (runtime ceilings), 81 (outer bound), constitution XI. Never log credentials, URLs with secrets, or repository contents. Scratch measurements stay in .tmp, never committed.
