# Callbacks compare the runtime generation after their body is read

## Problem

A workspace callback checks its token first and reads its body afterwards. The workspace row is loaded again
before the callback acts, but the generation of the runtime that sent the request was not compared with it.
Details: see private idea `01MB0CEGE3SVZ7DFN6DZMJR2X1`.

## Findings

- `verifyWorkspaceCallbackAuth` returns the generation of the verified token since the credential sync change
  (`2026-12-29-credential-sync-generation.md`).
- Every one of these routes loads the row again (`lifecycle-timings` with `loadWorkspaceCallbackIdentity`, the
  others with `assertWorkspaceCallbackResourceById`), so the comparison needs no extra read.
- The snapshot routes looked the workspace up before they read the body.

## Change

- [x] `assertWorkspaceCallbackResourceById` takes the token's generation and answers 410 when the row has
      another one.
- [x] `provisioning-failed` passes it.
- [x] The snapshot routes `prepare`, `progress`, `failure`, `complete`, `restore-result` and `upload-url`,
      and `lifecycle-timings`, read the body first and then look the workspace up with the generation.
      `lifecycle-timings` compares it in its own check.
- [x] `prepare` and `complete` do more work between that look-up and their write, so their write has the
      generation in its condition too (`askedByCurrentRuntime`). The first save of a chat is an insert,
      which takes no condition: the same transaction takes the row back.
- [x] A request that only its write refuses is answered 410 as well.

## Acceptance criteria

- [x] For each of the eight routes: a request whose runtime was replaced while its body was read is answered
      410 and changes nothing, and the current runtime's request works. Real SQL engine, real routes, real
      tokens, with and without a generation (`session-snapshot-callback-generation.test.ts`,
      `workspace-credential-generation-real-sql.test.ts`).
- [x] Without the comparison each of these cases fails and every control still passes.
- [x] `prepare` (over an unfinished save, over a completed one, and without one) and `complete` change no save
      when the runtime is replaced just before their write, and answer 410. Without the conditions these eight
      cases fail.
- [x] On staging (PR #3381), a VM workspace that fails is restarted, and a VM chat sleeps and wakes through its saved
      copy.
