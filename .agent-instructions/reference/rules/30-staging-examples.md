# Examples for [rule 30](../../../.claude/rules/30-never-ship-broken-features.md)

## Anti-Rationalization Rules

The following rationalizations are BANNED. If you catch yourself thinking any of these, you are about to ship broken code:

| Rationalization | Why It's Wrong |
|----------------|----------------|
| "The error is expected because the binding/config isn't set up yet" | If the config isn't set up, the feature doesn't work. Don't ship it. |
| "End-to-end testing requires a credential that isn't configured" | Then the feature is untestable, which means it is unshippable. Notify the human and stop. |
| "The feature flag correctly prevents users from hitting the broken path" | Feature flags that hide broken code are not features. They are broken code with a UI mask. |
| "The API returns the right response even though the underlying service errors" | If the service errors, the feature is broken. A 200 response wrapping a broken backend is a lie. |
| "This will work once [X] is configured/upgraded/deployed separately" | If it doesn't work NOW, it doesn't ship NOW. |
| "The UI correctly shows the option, it just errors when you use it" | A button that errors when clicked is worse than no button at all. |
| "I verified that the config endpoint works, which is the main change" | The main change is the FEATURE, not the config endpoint. Verify the feature. |
| "Staging verification isn't possible for this specific integration" | Then the feature isn't ready to merge. Alert the user. |
| "The code is correct, it's just a deployment/infrastructure issue" | Users don't experience code. They experience deployed software. If it's broken when deployed, it's broken. |

## Incident Reference

On 2026-04-25, an agent shipped the Artifacts-Backed Projects feature to production despite the feature erroring on staging. The agent rationalized the error ("Artifacts binding requires Wrangler v4+, which isn't available yet") and merged anyway. Every user who tried to create an Artifacts-backed project got an error. The feature was completely broken in production.

The correct action was to STOP, alert the user that Wrangler v4+ was required, and wait for a decision. Instead, the agent masked the error by removing the binding check from the config endpoint and merged broken code.

See the retained incident lesson in this rule.

On 2026-04-26, an agent shipped SAM Agent Phase A (PR #823) to production without ever testing the actual chat feature. The agent rationalized: "End-to-end chat requires a configured Anthropic platform credential" and substituted page-load checks for feature verification. The chat was completely broken (TransformStream deadlock, zero bytes streaming). The correct action was to notify the human about the missing credential and wait — not merge untested code.
