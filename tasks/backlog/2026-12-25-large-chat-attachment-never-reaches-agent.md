# A large file sent in a chat is accepted and shown, but never reaches the agent

## Problem

A person can attach a file of up to 50 MB to a chat message
(`ATTACHMENT_DEFAULTS.UPLOAD_MAX_BYTES`, `packages/shared/src/types/task.ts`). On staging2 a
follow-up message with one 40 MB file was accepted (202), shown in the chat as sent, and never
delivered to the agent. Nothing in the chat says so: the message looks like any other, and the
agent simply does not answer.

Sizes tried on staging2, one file per message, each sent to an idle agent:

| File size | Reached the agent                                                |
| --------- | ---------------------------------------------------------------- |
| 5 MB      | yes, delivery acknowledged on the first attempt                  |
| 10 MB     | yes, first attempt                                               |
| 20 MB     | yes, first attempt                                               |
| 30 MB     | yes, first attempt                                               |
| 40 MB     | no, in two separate chats (one watched for 281 s, one for 400 s) |

Nothing between 30 MB and 40 MB was tried, and nothing above 40 MB.

What the delivery record showed (`GET /api/projects/:projectId/sessions/:sessionId/durability`),
with the agent idle before the send:

| Time after the send | Delivery state | Attempts | Error recorded | Agent received it |
| ------------------- | -------------- | -------- | -------------- | ----------------- |
| 8 s                 | `queued`       | 0        | none           | no                |
| 21 s                | `delivering`   | 1        | none           | no                |
| 281 s               | `delivering`   | 1        | none           | no                |

The first attempt started one second after the message was accepted and never recorded an
outcome: no error, no retry time, no acceptance. About five minutes later the same delivery was
claimed again (a new attempt id, the attempt count still 1) with the same result. The first time
this was seen, the next claim came 400 seconds after the first. A small file sent four seconds
earlier in the same chat was delivered in under three seconds.

## Likely cause (not confirmed from logs)

`transferWorkspaceAttachments` (`apps/api/src/services/workspace-attachments.ts`) reads each file
whole into memory, wraps the bytes in a `Blob`, and posts them as a `FormData` body to the
workspace:

```ts
const bytes = new Uint8Array(await new Response(object.body).arrayBuffer());
body.append('files', new Blob([bytes], { type: object.contentType }), attachment.filename);
```

For a follow-up this runs inside the delivery attempt (`transferPromptAttachments`,
`apps/api/src/services/prompt-attachments.ts`, called from `VmPromptDeliveryAdapter.submit`). Two
or three copies of a 40 MB file come close to the 128 MB memory limit of a Worker isolate. An
attempt that is stopped for memory cannot record an outcome, which matches a delivery that stays
`delivering` with no error and is claimed again once its claim lapses. A transfer that only timed
out (`ATTACHMENT_TRANSFER_TIMEOUT_MS`, 60 seconds by default) would have recorded
`Attachment transfer failed` and a retry, and none was recorded.

The same function carries a task's first-message files (`workspace-ready-steps.ts`) and an
instant session's files (`instant-session.ts`). Those paths were not tested with a large file.

## Context

Found on 2026-12-25 while verifying PR #3264 (slice 4 of Inbox v2) on staging2, build
`cb8dbec92`. That PR does not change the delivery code: `workspace-attachments.ts`,
`prompt-attachments.ts`, `vm-prompt-delivery-adapter.ts` and `attachment-upload.ts` are identical
to `main`. It adds a streamed copy of each file before the message is accepted, in a different
request. So this is how delivery already behaved; it was not compared against a build of `main`
on staging.

Read the logs before changing code (rule 39): the first step is to find what stopped the attempt
(Worker logs for the delivery alarm of the chat's ProjectData object at the attempt time).

## Acceptance criteria

- [ ] The cause is confirmed from logs or a reproduction, not inferred.
- [ ] A file at the upload limit (50 MB) sent as a follow-up reaches the workspace, verified on
      staging with the agent reporting the file's size.
- [ ] The same is verified for a task's first message and for an inbox reply.
- [ ] The transfer does not hold the whole file in memory more than once (stream it, or lower the
      accepted size to what delivery can carry and say so at upload time).
- [ ] A delivery attempt that dies without an outcome is counted as an attempt, so it ends as
      `failed` after `maxAttempts` instead of being claimed again until the message expires.
- [ ] When a message's files cannot be delivered, the chat says so on that message.
- [ ] A test drives the real delivery entry point with a file larger than any buffer in the path
      (rule 81).
