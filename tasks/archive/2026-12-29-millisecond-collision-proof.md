# Prove a millisecond collision that agents cannot arrange live

Rule 30 requires the feature to work on staging. A normal live run cannot
prove which event wins a rare race. Rule 62 already requires a test through
the real entry point that fails when the fix is removed.

- [x] Record the decision in rule 30. Separate Raphaël's words from the
      coordinating agent's interpretation and state the three proof items.
- [x] Cover ordinary failures, deliberate gain, frequent events, the case
      without a logical fix and migration safety.
- [x] Point both rule 13 references and both /do instructions to rule 30.
- [x] Check the decision against these cases, verify the links and run the
      instruction budget. Keep the staging and video requirements intact.

## Verification

A rare collision needs the ordered regression, successful live flow and PR
explanation. Ordinary failures, deliberate gain and high frequency each
keep the full gate. Only the rare case without a logical fix and with events
normally seconds or minutes apart goes to an idea. Rule 31 remains in force.
All six links resolve. The examples and incident text moved intact to a
linked reference to meet the launch budget. Both budget commands passed.
