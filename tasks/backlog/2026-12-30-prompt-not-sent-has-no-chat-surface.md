# "Your last message was not sent" does not show in the project chat

## Problem

When a runtime is replaced before a prompt reaches the agent, the VM agent completes it as `not_sent`
(`packages/vm-agent/internal/acp/session_host_prompt_retired.go`, `ErrPromptNotSent`). The text "Your last
message was not sent. Please send it again." goes out only as a JSON-RPC error to ACP viewers. The task
callback records `task.errorMessage` and a `task.agent_error_recoverable` activity
(`apps/api/src/routes/tasks/callback.ts`), and SAM does not resend the message. No code in `apps/web/src`
reads that event or the `agent_prompt_not_sent` code, so the person likely sees their message with no answer
and no notice. Not checked in a browser.

## Context

Found by the go-specialist review of #3405's merge of `main` a31755cfc (2026-12-30). This is behaviour on
`main`. #3405's queued start (a fresh-start wake that carries the queued message) ends the same way when its
runtime is replaced before the message reaches the agent.

## Acceptance Criteria

- [ ] Reproduce on staging, or in a rendered UI test, what the project chat shows after a `not_sent` completion.
- [ ] The chat shows that the message was not sent and how to resend it, on desktop and mobile.
- [ ] A test drives the real callback or the stream event to the rendered notice.
