# Credential sync compares the runtime generation at write

## Problem

`agent-credential-sync.ts` checks which runtime is calling, like every workspace callback. The runtime's
credential generation (`callback_generation`) was not part of its final write. Details: see private idea
`01MB0CEGE3SVZ7DFN6DZMJR2X1`.

## Change

- [x] `verifyWorkspaceCallbackAuth` returns the generation of the verified token.
- [x] `agent-credential-sync.ts` uses that generation in the final write and in its closing identity check.

## Acceptance criteria

- [x] The current runtime's sync is stored, also after a recovery.
- [x] A sync is stored only for the runtime generation that sent it, on a real SQL engine and through the
      real route (`apps/api/tests/integration/agent-credential-sync-generation.test.ts`). Removing either
      check makes a test fail; the controls still pass.
- [ ] On staging, an Instant chat and a VM chat start and answer, and the Instant chat answers again after
      it slept and woke.
