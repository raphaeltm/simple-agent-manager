# Finished-save cleanup model

`FinishedSave.tla` checks the ownership protocol used by
`scheduled/finished-session-snapshot-purge.ts` and `scheduled/session-snapshot-purge-objects.ts`.
It models one completed generation, one successor, one purge, one competing wake/capture/keep
operation, and one Worker crash/restart. Unfinished capture generations are outside admission.
The `safe` predicate abstracts the SQL lifecycle, expiry, queued deadlines and workspace/task guards; SQL tests
independently exercise those fields. This is a bounded protocol check, not formal verification
of the implementation or arbitrary clients.

`Select` is a hint, `Claim` is the guarded UPDATE, and `Delete` is the atomic D1 batch that
inserts cleanup ownership and deletes snapshot metadata. `Purge` is the kept lookup/R2 effect;
`Release` acknowledges it. A crash clears only volatile selection/claim state. Generation keys
are immutable and successor keys are distinct. A kept-save transfer relies on the existing
kept-save lifecycle to own later expiry/discard; this model does not re-prove that subsystem.

Invariants check live and kept objects survive and committed cleanup never loses durable
ownership. `CleanupCompletes` assumes weak fairness of `Purge` and `Release`: scheduled work
eventually runs successfully. A permanent D1/R2 outage does not satisfy this assumption.

Use the repository's pinned TLC download procedure in
`.agent-instructions/reference/workspace-admission.md`, then from the repository root:

```sh
timeout -k 5s 60s java -Xmx512m -XX:+UseParallelGC -cp .tmp/tla2tools-1.8.0.jar tlc2.TLC -workers 1 -metadir .tmp/finished-save-model -config apps/api/tests/fixtures/finished-session-snapshot-purge/FinishedSave.cfg apps/api/tests/fixtures/finished-session-snapshot-purge/FinishedSave.tla
```

Observed completed run on JRE 17.0.21.1: **150 generated, 64 distinct, depth 9, zero queued**;
all invariants and the temporal property passed. Independent negative controls:

- Remove `safe` from `Delete`: `LiveSaveSurvives` fails after a wake between claim and deletion.
- Replace `queue' = {revision}` with an empty set: `CleanupTracked` fails at metadata deletion.
- Remove both fairness clauses: `CleanupCompletes` fails on a retained queue that never runs.

The implementation tests replay claim/deletion races, failure and interruption boundaries,
successor insertion, kept ownership, and full-batch progress against real SQLite.
