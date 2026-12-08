# Live Caddy fixture port collision

## Context and preflight

Follow-up to #3068: main run 48053435478, job 147433306640 failed in
mail-collector.live.test.ts waiting for Caddy's internal CA. Logs show Caddy
configured only an HTTP listener (port 36219), so no CA was generated.
`caddyBoxEnv` closes each ephemeral listener before allocating the next setting;
the kernel may return the same port for HTTP and HTTPS. Introduced in #2906.
Coordinator requested a separate root fix, forced collision regression, and
before/after evidence. #3035 does not cover this harness.

Classification: test-only cross-component-change (live harness → Caddy env).
No product or public interface changes, external API changes, secrets, or
deployment configuration changes. No documentation/spec updates needed.
Principles X/XI/XII: use existing net listeners; no sleeps, retries or timeout
changes. Reserve all ports together until allocation finishes. Staging cannot
exercise a local test fixture; verify with controlled allocation and real sockets.

## Checklist

- [ ] Reproduce reissued HTTP/HTTPS ports through real caddyBoxEnv entry.
- [ ] Keep all temporary listeners open until every box port is allocated.
- [ ] Cover uniqueness, listen-address formatting, release, and allocation failure cleanup.
- [ ] Record before/after repetition and real socket/live evidence.
- [ ] Run local checks, specialist/completion review, ready CI and CodeRabbit.
- [ ] Merge and monitor main/deployment separately from #3068.

## Acceptance

Every caddyBoxEnv port is distinct even when the allocator immediately reuses
released ports. Every reservation is released on success and failure. Regression
fails before and passes after without changed timeouts or skipped coverage.
