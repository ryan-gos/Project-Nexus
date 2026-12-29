# ADR-038: Serialize operations on one SQLite connection

- **Status:** Accepted
- **Date:** 2026-12-29
- **Wave:** 05 (hardening)
- **Relates to:** ADR-003 (SQLite behind `Database`), ADR-018, ADR-023 (partly superseded)

## Context

`SqliteDatabase.transaction` passed the instance itself to an async callback. Calls made by other
code on the same instance while the callback was suspended ran inside that transaction, and were
lost if it rolled back even though they had reported success.

## Decision

1. Operations on one instance run one at a time in call order. A transaction holds the connection
   from `BEGIN` to `COMMIT`/`ROLLBACK`.
2. The callback receives a separate handle. The handle stops working when the callback settles.
3. `AsyncLocalStorage` identifies calls made from inside the callback: calls on the instance join
   the transaction, and nested transactions are still rejected.
4. Concurrent `transaction`/`readTransaction` calls wait their turn instead of being rejected.
   This supersedes that part of ADR-023.
5. `close()` waits for operations already issued and rejects later ones. Calling it from inside a
   transaction is rejected.
6. Query parameters are copied at call time.

The `Database` interface and exported names are unchanged.

## Consequences

- A callback that awaits work on the same instance started from outside it (for example through a
  dispatcher or queue created earlier) now hangs.
- Two instances whose transactions call into each other in opposite order can deadlock.
- There is no queue timeout or cancellation: a callback that never settles blocks the instance.
- Long transactions delay unrelated reads. Use a second connection for concurrent reads.
