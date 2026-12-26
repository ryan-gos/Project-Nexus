# Wave 04 Acceptance Report

**Status:** Accepted (G1–G3 verified by G4; the single documentation finding closed by the conductor)
**Verifier:** G4 — Integration & QA Engineer (independent), conductor integration addendum below
**Baseline commit:** `1f25e30` (main; G1+G2+G3 merged + pins/docs approval) / API baseline `ddb17e7` (Wave 03)
**Verification commit:** `70a52e4` on `agent/g4-qa` (merged into `main`)
**Date:** 2026-12-27

## 1. Gate checklist

| Gate | Result |
| --- | --- |
| `npm run verify` exit 0 | PASS |
| Format / lint / build / typecheck | PASS — format:check 230 files, lint 51 source files, `tsc -b` + `tsc -p tsconfig.tests.json` clean |
| All tests pass, 0 skipped | PASS — 953 tests / 229 suites / 0 failed / 0 skipped (78 files) |
| API baseline: 0 removed/renamed vs `ddb17e7` | PASS — 47-file baseline snapshot, 0 removals; only approved Wave 04 additions |
| Existing tests intact | PASS — baseline 894 tests still pass; pin updates limited to approved files/exports/migration list |
| Docs match code | PASS after the conductor's ADR-030 correction |
| Stability | PASS — new suites 3x identical (59 tests / 18 suites); full suite 2x identical (953/229) |
| Windows compatibility | PASS — `wave-01.1-workspace-environment` + new suites 64 tests / 0 skipped |
| Timers / temp cleanup | PASS — conformance probe timers unref'd and cleared; no new temp files |
| Git clean after commit | PASS |
| Worktrees cleaned | PASS |

## 2. Test statistics (actual command output at G4)

- Baseline (`npm run build; npm test` at `1f25e30`): 894 tests / 211 suites / 0 fail / 0 skipped (`3726.81 ms`, 73 files).
- New G4 suites (5 files, 3x): 59 tests / 18 suites / 59 pass / 0 fail / 0 skipped (`332.31 / 331.60 / 314.12 ms`).
- Windows compatibility run: 64 tests / 19 suites / 0 fail / 0 skipped (`404.61 ms`).
- Full suite (2x): 953 tests / 229 suites / 0 fail / 0 skipped (`3839.97 / 3822.49 ms`).
- Gate leg (`npm run verify`): format:check 230 files, lint 51 files, build+typecheck OK, 953/229/0/0 (`VERIFY_EXIT=0`).

## 3. New independent QA suites

| File | Tests |
| --- | --- |
| `tests/wave-04-sse.test.ts` | 22 |
| `tests/wave-04-conformance.test.ts` | 12 |
| `tests/wave-04-fixtures.test.ts` | 6 |
| `tests/wave-04-revision.test.ts` | 9 |
| `tests/wave-04-boundaries.test.ts` | 10 |

## 4. Wave 04 API additions (verified)

| Module | Symbols | Count |
| --- | --- | --- |
| `packages/core/src/sse.ts` (`@nexus/core`) | `encodeSseFrame`, `decodeSseFrame`, `encodeSseFrames`, `parseSseFrames`, `sseResponseHeaders`, `cancelSseStream` | 6 |
| `packages/core/src/provider-conformance.ts` (`@nexus/core`) | `ConformanceCheck`, `ConformanceReport`, `ProviderConformanceOptions`, `ProviderConformanceCheckIds`, `checkProviderAdapter` | 5 |
| `packages/cli/src/providers/fixture-provider.ts` | `fixtureProviderDescriptor`, `ProviderFixtureMatch`, `ProviderFixtureResponse`, `ProviderFixture`, `createFixtureProviderFactory` | 5 |
| `packages/infrastructure/src/migrations/0003-session-revisions.ts` (`@nexus/infrastructure`) | `sessionRevisionsMigration` | 1 |
| Core index | `export * from "./provider-conformance.js"`, `export * from "./sse.js"` | +2 (18 → 20) |
| Infrastructure index | `export * from "./migrations/0003-session-revisions.js"` | +1 (9 → 10) |

Source graph: 51 files, acyclic, direction `contracts <- infrastructure <- core <- cli` holds. Zero runtime dependencies added.

## 5. Defects

| ID | Severity | Issue | Resolution |
| --- | --- | --- | --- |
| D1 | Low (docs) | `ADR-030` listed a `out-of-range` decode reason that the implementation never emits (`decodeSseFrame` reports `missing`/`invalid` for `id`) | Fixed by the conductor: the reason list is now `missing` | `invalid` with an explicit correction note; no code change needed |

No functional defects (high/medium/low) were found in SSE framing, provider conformance, fixture replay or optimistic revision.

## 6. Residual risks

- `InMemorySessionStore` has no revision/optimistic-check parity; `SessionDescriptor`/`SessionStore` contracts are unchanged, so optimistic checking is SQLite-store-specific.
- Databases migrated only to `0002` fail `SqliteSessionStore` operations until `0003_session_revisions` is applied.
- `cancelSseStream` stamps cancel frames with `Date.now()` (no injectable clock).
- Conformance probes use `unref()` timers, so a host awaiting only a probe can exit before the budget fires.
- Fixture cloning uses JSON round-tripping (drops `undefined`, rejects non-JSON values).
- SSE carries the frame index in `id:`; resumable HTTP transport needs an explicit `Last-Event-ID`/replay contract.
- CI now runs the verify matrix on ubuntu + windows; macOS is still absent.

## 7. Conclusion and next stage

**Wave 04 accepted.** SSE transport encoding, provider-adapter conformance with recorded fixtures, and optimistic session revision are implemented, independently verified through public package roots, additive-only against `ddb17e7`, and green at 953 tests / 0 failures / 0 skipped.

Proposed Wave 05:
1. HTTP server surface with an SSE endpoint: `sseResponseHeaders()` + `encodeSseFrames()`, client disconnect wired to `cancelSseStream`, injectable cancel clock; tests for real request/abort/close, headers, heartbeat and backpressure.
2. Vendor adapters with recorded real fixtures under the fixture provider, gated by `checkProviderAdapter` in CI.
3. Revision in the public contract plus `InMemorySessionStore` parity (optional `revision`/`expectedRevision`, additive minor bump).
4. `macos-latest` added to the verify matrix.
5. Observability sink adapters driven by `ObservabilityBridge` with secret-leakage tests.

## Addendum — Conductor integration (post-G4)

G4's commit `70a52e4` was merged with `--no-ff`. The conductor corrected ADR-030's decode-reason list, wrote this report, cleaned the `g4-qa` worktree/branch, pushed `main` and re-ran the full gate.

## Addendum — Windows CI format:check (run 51976999001)

**Status:** Root cause confirmed; not a Wave 04 code defect.
**Run:** 51976999001 attempt 2, headSha `f7d4c5c`. Ubuntu verify success. Windows verify fail at `npm run format:check`.

**Cause:** `actions/checkout@v4` on `windows-latest` uses `core.autocrlf=true`. This repo had no `.gitattributes`. Worktree files become CRLF. `scripts/format.mjs` `normalize()` always rewrites `\r\n` → `\n`, so every checked file fails. Local Windows pass because `core.autocrlf` is false/unset and the worktree is already LF. File count is 231 (same set as local), not ~2000 extra files.

**Fix:** `.gitattributes` with `* text=auto eol=lf` so checkout is LF on all runners.
