# Wave 02-C Acceptance Report

**Status:** Accepted (C1–C3 verified; D1–D6 closed by conductor)
**Verifier:** C4 — Integration & QA Engineer (independent), conductor integration addendum below
**Baseline commit:** `1de5ca4` (main; C1+C2+C3 merged + conductor contract docs) / API baseline `02b5a74` (Wave 02-B)
**Verification commit:** `5c2c28f` on `agent/c4-qa` (merged into `main` as `557d402`, parent verified = `1de5ca4`)
**Date:** 2026-12-26

## 1. Gate checklist

| Gate | Result |
| --- | --- |
| `npm run verify` exit 0 | PASS — exit 0; format:check, lint, build, typecheck, test |
| Format / lint / build / typecheck | PASS |
| All tests pass, 0 skipped | PASS — 449 tests / 105 suites / 449 pass / 0 fail / 0 skipped at C4 verification (plus conductor docs-consistency regression test) |
| API baseline no unexpected removals | PASS — 0 removed/renamed vs `02b5a74`; only expected Wave 02-C additions |
| Existing tests intact | PASS — baseline 394 tests still pass; existing tests updated only where migration list (`0002_sessions`) legitimately changed (C1, reported) |
| Docs match code | PASS after conductor fixes D1–D6 (see addendum) |
| Git clean after commit | PASS |
| Worktrees cleaned | PASS |

## 2. Test statistics (actual command output at C4)

- Baseline (`npm run build` then `npm test` at `1de5ca4`): 37 files, `tests 394`, `suites 93`, `pass 394`, `fail 0`, `skipped 0`, `duration_ms 1941.4902`.
- After (`npm test` at `5c2c28f`): 41 files, `tests 449`, `suites 105`, `pass 449`, `fail 0`, `skipped 0`.
  - Run 1: `duration_ms 3823.5714`; Run 2: `duration_ms 2357.4931`.
- New QA suites 3x: 55 tests / 12 suites / 55 pass / 0 fail / 0 skipped; durations 1200.3 ms / 761.4 ms / 693.0 ms.
- Workspace environment suites (Windows): 23 tests / 3 suites / 23 pass / 0 skipped; `Windows link capability: dir:created, junction:created`.
- `npm run verify` test leg: 449 / 105 / 0 fail / 0 skipped, `duration_ms 5480.4634`.
- Temp leftovers: none new (2 pre-existing `nexus-*` dirs before and after).

## 3. API additions (all additive)

| Package | Addition |
| --- | --- |
| `@nexus/contracts` | `AgentErrorCategories`, `AgentErrorCategory` |
| `@nexus/core` | `createKernelComposition`, `getProviderRuntime`; `NexusKernel.providerRuntime`; `KernelOptions.providerRuntime?`; `export * from "./composition.js"` |
| `@nexus/infrastructure` | `SqliteSessionStoreOptions`, `SqliteSessionStore`; `sessionsMigration`; `infrastructureMigrations` = `[0001_baseline, 0002_sessions]` |

Verified 0 removed/renamed exports across all `packages/*/src` against `02b5a74` (`tests/wave-02c-boundaries.test.ts`).

## 4. C4 findings and conductor resolution

| ID | Severity | Issue | Resolution |
| --- | --- | --- | --- |
| D1 | Low (docs) | ADR-018 said `persistence-failed` "not yet listed" in contracts.md §3 | Fixed: ADR-018 now states it is listed in contracts.md §3 and Follow-ups pruned |
| D2 | Low (docs) | `docs/wave-02c/session-persistence.md` and `runtime-hardening.md` carried stale "not yet listed/not edited here" notes | Fixed: both updated to point at the updated contracts.md sections |
| D3 | Low (docs) | `docs/infrastructure/README.md` said typecheck/test only cover `packages/*/test/**/*.ts` | Fixed: README now includes `tests/**/*.ts` / `tests/**/*.test.ts` |
| D4 | Low (docs) | contracts.md §5 reserved service key list omitted `nexus.core.providerRuntime` | Fixed: key added to the reserved list |
| D5 | Low (docs) | contracts.md §9 omitted Wave 02-C root verification suites | Fixed: `tests/wave-02c-*.test.ts` rows added |
| D6 | Low (behaviour/docs) | Circular metadata accepted by `InMemorySessionStore` (`structuredClone`) but rejected by `SqliteSessionStore` (JSON) | Documented semantics unified in ADR-018 §Decision 5, contracts.md §6 and `docs/wave-02c/session-persistence.md` (explicit divergence; runtime behaviour unchanged, no untested runtime change) |

No functional defects were found in C1/C2/C3; 55 independent verification tests pass.

## 5. Residual risks

- `resume()` reads are not in a transaction (TOCTOU under concurrent writers) — documented in ADR-018/contracts.md §6.
- No busy-timeout/retry for concurrent SQLite writers; lock errors map to `persistence-failed`.
- JSON clone differences (`undefined` dropped; `Date`/`Map`/`Set` not preserved; cycles rejected — D6 documented).
- `SqliteSessionStore` has no `NexusModule`/composition-root wiring yet.
- `AgentRuntime` per-run adapter disposal occurs only when `result()` is called.
- Session/agent events remain reserved; provider request events for the agent port are not implemented.

## 6. Conclusion and next stage

Wave 02-C is **accepted**: migration `0002_sessions` + `SqliteSessionStore`, kernel-owned `ProviderRuntime` composition and D-B3..D-B6 runtime hardening are verified independently through public package roots; additive-only API and dependency/acyclicity guards hold; `npm run verify` is green with 0 failures and 0 skipped.

Proposed Wave 02-D (Platform Core):
1. Session runtime wiring: a `NexusModule`/composition root exposing `SqliteSessionStore` under a documented service key with lifecycle/config selection.
2. Agent ↔ session hand-off: run start/message append/checkpoint save helpers and session event emission using existing `SessionEventTypes`.
3. Provider request events/metrics: `nexus.provider.request.{started,completed,failed}` and correlation propagation through `ProviderRuntime` and `AgentProviderPort`.
4. Concurrency hardening: snapshot transaction for `resume()`, busy-timeout/retry, optional revision checks; concurrency/TOCTOU tests.

## Addendum — Conductor integration (post-C4)

C4's commit `5c2c28f` was kept on `agent/c4-qa` (reflog/object verified; parent `1de5ca4`) and merged into `main` with `--no-ff` as `557d402` (no history rewritten). The conductor then wrote this report, fixed D1–D5, unified D6 wording without changing runtime behaviour, and added `tests/wave-02c-docs-consistency.test.ts` to guard the documentation statements against regressions. Final gate on `main` after these changes is recorded in the conductor report.

Final gate on `main` after the conductor changes: `npm run verify` -> `VERIFY_EXIT=0` with format:check, lint, build, typecheck (packages + root tests) and 455 tests / 106 suites / 0 failed / 0 skipped (449 C4-verified tests + 6 docs-consistency tests).
