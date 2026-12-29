# Remove the Instant SAM tools local-address kill switch

## Problem

The Instant (Cloudflare container) chat SAM tools local-address path ships with a typed admin
kill switch, `chat.instantSamToolsLocalAddressEnabled`, as the way back if the path misbehaves.
Once the path has run reliably in production for long enough, the switch should be removed so the
token-less local address is the only path and there is no dead fallback to maintain.

This task tracks that removal (condition 5 of the design, rule 42 — no untracked degrading
placeholders). The switch is `true` by default.

## Prerequisites before removal

- The local-address path has been the production default (`true`) and stable for a sustained
  period, with no fallback-triggering incidents.
- The capability (`samToolsLocalAddress`) is advertised by every container image in rotation,
  so the capability probe always resolves true and the token-bearing fallback is never taken.

## Implementation checklist

- [ ] Remove `chat.instantSamToolsLocalAddressEnabled` from `FEATURE_SETTINGS`
      (`apps/api/src/services/admin-settings-features-definitions.ts`) and from the
      `AdminSettingName` union (`apps/api/src/services/admin-setting-definitions.ts`).
- [ ] In `resolveInstantSamToolsLocalAddress`
      (`apps/api/src/services/instant-sam-tools-local-address.ts`), drop the switch read; keep
      the capability probe as the sole gate (the local address is emitted whenever the agent
      advertises `samToolsLocalAddress`).
- [ ] Drop the second read of the switch, on the wake path: `isInstantSamToolsLocalAddressSwitchEnabled`
      in `wakeFromSnapshot` (`apps/api/src/durable-objects/vm-agent-container.ts`), then the function.
- [ ] Remove the switch-off tests of the resolver, the first start, an added session and the wake.
      Search `apps/api/tests` for `instantSamToolsLocalAddressEnabled`; the resolver's own test is
      `apps/api/tests/unit/services/instant-sam-tools-local-address.test.ts`.
- [ ] Remove the references to this task file from the switch comment and the resolver doc block.

## Acceptance criteria

- No `chat.instantSamToolsLocalAddressEnabled` setting remains in the registry or the name union.
- The Instant local-address path is gated only by the advertised agent capability.
- `pnpm --filter @simple-agent-manager/api typecheck` and the resolver test suite pass.
