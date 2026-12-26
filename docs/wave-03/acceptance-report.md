# Wave 03 Acceptance Report

**Status:** Accepted (F1–F3 verified by F4; D-W03-1 fixed by the conductor, D-W03-2..4 docs closed)
**Verifier:** F4 — Integration & QA Engineer (independent), conductor integration addendum below
**Baseline commit:** `a9e93c2` (main; F1+F2+F3 merged + boundary/ADR/contract-map approval) / API baseline `f8d1708` (Wave 02-E)
**Verification commit:** `ef0ff24` on `agent/f4-qa` (merged into `main`)
**Date:** 2026-12-26

## 1. Gate checklist

| Gate | Result |
| --- | --- |
| `npm run verify` exit 0 | PASS |
| Format / lint / build / typecheck | PASS — format:check 210 files, lint 47 source files, `tsc -b` + `tsc -p tsconfig.tests.json` clean |
| All tests pass, 0 skipped | PASS — 816 tests / 194 suites / 0 failed / 0 skipped at F4 verification |
| API baseline: 0 removed/renamed vs `f8d1708` | PASS — only approved Wave 03 additions |
| Existing tests intact | PASS — baseline 748 tests still pass; boundary pins updated only for approved files/exports |
| Docs match code | PASS after conductor fixes D-W03-2..4 |
| Stability | PASS — new suites 3x identical; `npm test` 2x identical |
| Windows compatibility | PASS — `wave-01.1-workspace-environment` + new suites 73 tests / 0 skipped |
| Timers / temp cleanup | PASS — heartbeat timers tracked to 0; no `nexus-w03-*` leftovers |
| Git clean after commit | PASS |
| Worktrees cleaned | PASS |

## 2. Test statistics (actual command output at F4)

- Baseline (`npm run build; npm test` at `a9e93c2`): 748 tests / 177 suites / 748 pass / 0 fail / 0 skipped (`8068.2 ms`).
- New F4 suites (5 files, 3x): 68 tests / 17 suites / 68 pass / 0 fail / 0 skipped (`1932.4 / 1297.7 / 1254.9 ms`).
- Full suite (2x): 816 tests / 194 suites / 816 pass / 0 fail / 0 skipped (`6627.3 / 6770.6 ms`).
- Gate leg (`npm run verify`): format:check 210 files, lint 47 files, build+typecheck OK, 816/194/0/0 (`VERIFY_EXIT=0`).

## 3. New independent QA suites

| File | Tests |
| --- | --- |
| `tests/wave-03-product-command.test.ts` | 13 |
| `tests/wave-03-stream-framing.test.ts` | 18 |
| `tests/wave-03-observability.test.ts` | 21 |
| `tests/wave-03-boundaries.test.ts` | 10 |
| `tests/wave-03-docs-consistency.test.ts` | 6 |

## 4. Additive API (approved)

| Package | Addition |
| --- | --- |
| `@nexus/core` | `stream-framing.ts` (9): `StreamFrameKind`, `StreamFrame`, `StreamFramingOptions`, `FrameBufferResult`, `createFrameStream`, `createFrameBuffer`, `cancelFrames`, `isTerminalFrame`, `frameText`; `observability-bridge.ts` (9): `DEFAULT_OBSERVABILITY_PREFIXES`, `DEFAULT_OBSERVABILITY_REDACT_KEYS`, `OBSERVABILITY_PAYLOAD_SUMMARY_MAX_LENGTH`, `ObservabilityBridgeOptions`, `KernelObservabilityTarget`, `KernelObservabilityBridgeOptions`, `ObservabilityBridge`, `createObservabilityBridge`, `createKernelObservabilityBridge`; index re-exports +2 |
| `@nexus/cli` | `product.ts` (4): `ProductCliIo`, `runProductRunCommand`, `runSessionCreateCommand`, `runSessionDeleteCommand`; new commands `run`, `session create`, `session delete` |
| `@nexus/contracts`, `@nexus/infrastructure` | unchanged |
| Source graph | 47 files, acyclic, direction `contracts <- infrastructure <- core <- cli` holds |

## 5. Defects and resolution

| ID | Severity | Issue | Resolution |
| --- | --- | --- | --- |
| D-W03-1 | Low (requirement gap) | `nexus run --timeout 0` (and sub-millisecond budgets) returned success because the echo adapter settles in microtasks before the timer macrotask; the brief expected a tiny timeout to fail | Fixed by the conductor: the CLI now requires a strictly positive millisecond value (`/^[1-9]\d*$/`) and rejects `0`, negatives and non-numeric values with `error: NEXUS_VALIDATION --timeout must be a positive integer (milliseconds)`; regression cases added to `packages/cli/test/product-command.test.ts`. Runtime timeout enforcement for slow adapters was already correct and covered |
| D-W03-2 | Low (docs) | `docs/wave-03/product-command.md` composition section omitted exported/internals names and carried a stale boundary note | Fixed: exports (`ProductCliIo`, `runProductRunCommand`, `runSessionCreateCommand`, `runSessionDeleteCommand`) and internals (`openSessionStore`, `createEchoAgentFactory`, `createProductRunStack`) documented; boundary note updated to 47 files |
| D-W03-3 | Low (docs) | `docs/wave-03/observability-bridge.md` / ADR-029 omitted `ObservabilityBridgeOptions`, `KernelObservabilityTarget`, `KernelObservabilityBridgeOptions` | Fixed: exported type names added to the API section |
| D-W03-4 | Low (docs) | `docs/wave-03/stream-framing.md` and `observability-bridge.md` still described 44-file pins and missing ADR rows | Fixed: both now record the approved 47-file pins, the two new core re-exports and ADR-027..029 |

No functional defects were found in stream framing, observability mapping, or the product command beyond D-W03-1.

## 6. Residual risks

- Timeout failure is only observable against a slow adapter; the built-in echo agent answers instantly, so CLI timeout failure requires `--timeout` rejection (D-W03-1) or a custom agent.
- No real transport (SSE/WebSocket) integration yet: `StreamFrame` is transport-ready, not transport-wired.
- No vendor provider adapters; product `run` coverage is echo-only.
- No concurrent CLI runs against one SQLite database; no optimistic `revision`.
- CI remains Ubuntu-only; Windows verified locally with 0 skipped.
- Redaction/correlation/framing invariants have deterministic coverage only (no property/fuzz tests).

## 7. Conclusion and next stage

**Wave 03 accepted.** The product command (`nexus run`, `session create/delete`), the transport-ready stream framing layer, and the observability bridge are implemented, independently verified through public package roots, additive-only against `f8d1708`, and green with 0 failures and 0 skipped.

Proposed Wave 04:
1. Transport surface: SSE/WebSocket adapter that serializes `StreamFrame`, with cancellation propagation and backpressure tests (uses ADR-028 framing).
2. Vendor provider adapters behind `ProviderFactory` (auth, rate limits, capability conformance) with contract tests and a recorded-fixture strategy.
3. Concurrency: optimistic `revision` (migration `0003`), concurrent CLI run tests, snapshot resume under contention.
4. Cross-platform CI (ubuntu + windows + macos) with a Windows path test job and migration gates.
5. Observability follow-through: sink adapters (file/OTLP), correlation dashboards, and fault-injection for shutdown/stream cancellation.

## Addendum — Conductor integration (post-F4)

F4's commit `ef0ff24` was merged with `--no-ff`. The conductor then fixed D-W03-1 (positive `--timeout` validation + regression tests), closed D-W03-2..4, added the Wave 03 root suites to `contracts.md` §9, wrote this report, cleaned the `f4-qa` worktree/branch, pushed `main`, and re-ran the full gate.
