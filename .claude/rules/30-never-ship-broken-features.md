# Never Ship Broken Features (ABSOLUTE RULE)

## This Rule Overrides All Others

If a feature does not work end-to-end on staging as an end user would experience it, **you do NOT merge**. Period. No exceptions. No rationalizations. No workarounds. No "it's expected because [reason]."

This rule exists because an agent shipped a broken feature to production after rationalizing staging errors as "expected." The feature errored on every use. The user was explicit: **"Never. Ever. Do that again."**

## The Hard Gate

When asked to test on staging, you MUST:

1. **Complete a full end-to-end test as an end user would.** Not a page load. Not a navigation check. The actual feature, exercised from start to finish, producing the expected outcome.
2. **If the feature errors, fails, or does not produce the expected outcome: STOP.** Do not merge. Do not rationalize. Do not create workarounds. Alert the user immediately.
3. **If infrastructure or tooling prevents the feature from working (e.g., wrong Wrangler version, missing binding, unsupported API): STOP.** This means the feature is not ready. Do not merge a feature that cannot function in the deployed environment.

## A millisecond collision that cannot be arranged live

Raphaël (2026-12-29) said “Ideally, we have a logical fix to it.” He added,
“if they're extremely unlikely, if they're environmental, … I don't want to be held back by that.”

Fix the logic whenever possible. The coordinating agent's interpretation follows.

The hard gate still applies if ordinary use can reproduce the problem, if the
events occur thousands of times a minute, or if someone could deliberately
cause the collision **and** benefit from it, for example by gaining access
to another user's account, another workspace or additional privileges.
Rule 31 still applies to migrations.

Only use the following proof for a rare environmental race that requires
two events within milliseconds of each other and that agents cannot arrange
live by permitted means. A fix needs all three items. No human waiver is needed.

1. Control the event order in a test through the real entry point. Show it
   fails without the fix and passes with it (rule 62).
2. Run the ordinary flow end to end on staging and record it as usual (rule 13).
3. Explain in one PR sentence why agents cannot show the collision live.

For such a race with no logical fix, if the events normally occur seconds
or minutes apart, record an idea and continue. The hard gate above still applies.

## Anti-Rationalization Rules

Never excuse a broken flow because an error was expected, a flag hides it,
a credential or binding is missing, a later deployment might help, or only
the UI, API or configuration passed. Read the [banned shortcuts and incidents](../../.agent-instructions/reference/rules/30-staging-examples.md).

## What "End-to-End" Means

For any feature, the end-to-end test must:

1. **Start from the UI entry point** — the button, form, page, or action the user would use
2. **Execute the complete flow** — fill forms, click buttons, submit, wait for results
3. **Verify the outcome** — the expected result appears, data is persisted, the action completes successfully
4. **Encounter ZERO errors** — no error toasts, no console errors related to the feature, no failed API calls, no error states

If ANY step produces an error, the feature is broken. Full stop.

## When the Feature Cannot Work on Staging

If the feature genuinely cannot function on staging due to infrastructure limitations, missing credentials, or missing configuration:

1. **Do NOT merge.** The feature is not ready.
2. **Add a comment on the PR** explaining exactly what is missing and what needs to happen.
3. **Notify the human via `request_human_input`** (SAM MCP tool) with:
   - What is broken and why
   - What credential, secret, or infrastructure change is needed
   - What the options are (configure the missing piece, defer the feature, find an alternative approach)
4. **Label the PR `needs-human-review`.**
5. **Wait for the user's decision.** Do not self-resolve by masking the broken functionality.

## Relationship to Other Rules

- **Rule 13 (Staging Verification)** selects the required proof. When staging is required, the live flow must pass.
- **Rule 21 (Timeout Merge Guard)** says don't merge under time pressure. This rule says don't merge under ANY pressure if the feature is broken.
- **Rule 22 (Infrastructure Merge Gate)** says infrastructure items block merge. This rule says ANY broken behavior blocks merge.
