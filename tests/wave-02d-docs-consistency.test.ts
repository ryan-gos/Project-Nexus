import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { describe, it } from "node:test";

const ROOT = new URL("../", import.meta.url);

async function read(relativePath: string): Promise<string> {
  return readFile(new URL(relativePath, ROOT), "utf8");
}

function collectExportNames(source: string): Set<string> {
  const names = new Set<string>();
  const pattern =
    /^export\s+(?:declare\s+)?(?:async\s+)?(?:interface|type|const|let|var|function|class|enum)\s*\*?\s*([A-Za-z_$][\w$]*)/gm;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source)) !== null) {
    if (match[1] !== undefined) names.add(match[1]);
  }
  return names;
}

function countIts(source: string): number {
  return source.split(/\r?\n/).filter((line) => /^\s*it\(/.test(line)).length;
}

describe("Wave 02-D documentation consistency", () => {
  it("keeps the ADR index complete for ADR-001..ADR-023 with every status Accepted", async () => {
    const index = await read("docs/architecture/adr/README.md");
    const rows = [...index.matchAll(/^\|\s*ADR-(\d{3})\s*\|(.+)$/gm)].map((match) => ({
      number: Number(match[1]),
      row: match[2] ?? "",
    }));
    const numbers = rows.map((entry) => entry.number);
    for (let n = 1; n <= 23; n += 1) {
      assert.ok(numbers.includes(n), "ADR index must contain ADR-" + String(n).padStart(3, "0"));
    }
    for (const entry of rows) {
      assert.ok(entry.row.includes("Accepted"), "ADR-" + String(entry.number).padStart(3, "0") + " must be Accepted");
    }
    for (const { number, term } of [
      { number: 21, term: "nexus.core.sessions" },
      { number: 22, term: "AgentSessionBridge" },
      { number: 23, term: "read snapshot" },
    ]) {
      const row = rows.find((entry) => entry.number === number);
      assert.ok(row !== undefined && row.row.includes(term), "ADR-" + String(number) + " index row must mention " + term);
      assert.ok(row.row.includes("Wave 02-D"), "ADR-" + String(number) + " index row must be tagged Wave 02-D");
    }

    const adrFiles = await readdir(new URL("docs/architecture/adr/", ROOT));
    for (let n = 1; n <= 23; n += 1) {
      const prefix = "ADR-" + String(n).padStart(3, "0") + "-";
      assert.ok(
        adrFiles.some((name) => name.startsWith(prefix) && name.endsWith(".md")),
        "missing ADR file for " + prefix,
      );
    }
  });

  it("keeps ADR-021 aligned with the session-composition code", async () => {
    const adr = await read("docs/architecture/adr/ADR-021-session-store-kernel-wiring.md");
    for (const term of [
      "SESSION_STORE_SERVICE_KEY",
      "SESSION_STORE_MODULE_ID",
      "nexus.core.sessions",
      "createSessionStoreModule",
      "session-composition.ts",
      "getSessionStore",
      "createKernelComposition",
      "migrateSessions",
      "ValidationError",
      "NEXUS_VALIDATION",
      "ConflictError",
      "NEXUS_CONFLICT",
      "MigrationError",
      "NEXUS_MIGRATION",
      "ModuleError",
      "NEXUS_MODULE",
      "opens, closes or disposes the `Database`",
      "Default-off session wiring",
      "version `1.0.0`",
    ]) {
      assert.ok(adr.includes(term), "ADR-021 must document " + term);
    }

    const source = await read("packages/core/src/session-composition.ts");
    const names = collectExportNames(source);
    for (const name of [
      "SESSION_STORE_SERVICE_KEY",
      "SESSION_STORE_MODULE_ID",
      "SessionStoreModuleOptions",
      "createSessionStoreModule",
      "CompositionOptions",
      "registerSessionComposition",
      "getSessionStore",
    ]) {
      assert.ok(names.has(name), "Wave 02-D symbol missing from session-composition.ts: " + name);
    }
    for (const name of [
      "SESSION_STORE_SERVICE_KEY",
      "SESSION_STORE_MODULE_ID",
      "createSessionStoreModule",
      "createKernelComposition",
      "getSessionStore",
    ]) {
      assert.ok(adr.includes(name), "ADR-021 must document symbol " + name);
    }
    assert.match(source, /export const SESSION_STORE_SERVICE_KEY = "nexus\.core\.sessions"/);
    assert.match(source, /export const SESSION_STORE_MODULE_ID = "nexus\.core\.sessions"/);
    assert.match(source, /version: "1\.0\.0"/);
    assert.match(source, /provides: \[SESSION_STORE_SERVICE_KEY\]/);
    assert.match(source, /MigrationError|Migrator/);
  });

  it("keeps ADR-022 aligned with the event contracts, runtimes and bridge", async () => {
    const adr = await read("docs/architecture/adr/ADR-022-runtime-domain-events-and-session-bridge.md");
    for (const term of [
      "nexus.provider.request.started",
      "nexus.provider.request.completed",
      "nexus.provider.request.failed",
      "nexus.agent.run.started",
      "nexus.agent.run.succeeded",
      "nexus.agent.run.failed",
      "nexus.agent.run.cancelled",
      "nexus.session.created",
      "nexus.session.archived",
      "nexus.session.message.appended",
      "nexus.session.checkpoint.saved",
      "nexus.session.resumed",
      "ProviderRequestStartedEventPayload",
      "ProviderRequestCompletedEventPayload",
      "ProviderRequestFailedEventPayload",
      "ProviderRequestEventPayload",
      "AgentRunStartedEventPayload",
      "AgentRunSucceededEventPayload",
      "AgentRunFailedEventPayload",
      "AgentRunCancelledEventPayload",
      "AgentRunEventPayload",
      "SessionEventPayload",
      "SerializedNexusError",
      "AgentSessionBridge",
      "beginRun",
      "checkpoint",
      "resume",
      "archive",
      "restore",
      "agent-session-bridge.ts",
      "Best-effort emission",
      "requestId",
    ]) {
      assert.ok(adr.includes(term), "ADR-022 must document " + term);
    }

    const providerNames = collectExportNames(await read("packages/contracts/src/provider.ts"));
    for (const name of [
      "ProviderEventTypes",
      "ProviderEventType",
      "ProviderRequestMethod",
      "ProviderRequestOutcome",
      "ProviderRequestEventBase",
      "ProviderRequestStartedEventPayload",
      "ProviderRequestCompletedEventPayload",
      "ProviderRequestFailedEventPayload",
      "ProviderRequestEventPayload",
    ]) {
      assert.ok(providerNames.has(name), "provider.ts missing " + name);
      assert.ok(adr.includes(name), "ADR-022 must document " + name);
    }
    const agentNames = collectExportNames(await read("packages/contracts/src/agent.ts"));
    for (const name of [
      "AgentRunEventBase",
      "AgentRunStartedEventPayload",
      "AgentRunSucceededEventPayload",
      "AgentRunFailedEventPayload",
      "AgentRunCancelledEventPayload",
      "AgentRunEventPayload",
    ]) {
      assert.ok(agentNames.has(name), "agent.ts missing " + name);
      assert.ok(adr.includes(name), "ADR-022 must document " + name);
    }
    const sessionNames = collectExportNames(await read("packages/contracts/src/session.ts"));
    for (const name of [
      "SessionCreatedEventPayload",
      "SessionArchivedEventPayload",
      "SessionMessageAppendedEventPayload",
      "SessionCheckpointSavedEventPayload",
      "SessionResumedEventPayload",
      "SessionEventPayload",
    ]) {
      assert.ok(sessionNames.has(name), "session.ts missing " + name);
      assert.ok(adr.includes(name), "ADR-022 must document " + name);
    }

    const bridgeNames = collectExportNames(await read("packages/core/src/agent-session-bridge.ts"));
    assert.deepEqual([...bridgeNames].sort(), ["AgentSessionBridge", "AgentSessionBridgeOptions", "BeginRunInput"]);
    const bridgeSource = await read("packages/core/src/agent-session-bridge.ts");
    for (const method of ["async beginRun(", "async checkpoint(", "async resume(", "async archive(", "async restore("]) {
      assert.ok(bridgeSource.includes(method), "AgentSessionBridge missing " + method);
    }
  });

  it("keeps ADR-023 aligned with the SQLite concurrency hardening code", async () => {
    const adr = await read("docs/architecture/adr/ADR-023-sqlite-concurrency-hardening.md");
    for (const term of [
      "busyTimeoutMs",
      "foreignKeys",
      "readTransaction",
      "retries",
      "retryDelayMs",
      "BEGIN DEFERRED",
      "BEGIN IMMEDIATE",
      "PRAGMA busy_timeout",
      "isSqliteBusyError",
      "resume()",
      "ValidationError",
      "SessionError",
      "DatabaseError",
      "revision",
      "Follow-ups",
    ]) {
      assert.ok(adr.includes(term), "ADR-023 must document " + term);
    }

    const dbSource = await read("packages/infrastructure/src/database.ts");
    for (const signature of ["busyTimeoutMs?: number;", "foreignKeys?: boolean;", "readTransaction?<T>", "PRAGMA busy_timeout", "BEGIN DEFERRED", "BEGIN IMMEDIATE"]) {
      assert.ok(dbSource.includes(signature), "database.ts missing documented member: " + signature);
    }
    const storeSource = await read("packages/infrastructure/src/session-store.ts");
    for (const signature of ["busyTimeoutMs?: number;", "retries?: number;", "retryDelayMs?: number;", "function isSqliteBusyError", "function delay", "db.readTransaction !== undefined ? db.readTransaction(work) : db.transaction(work)"]) {
      assert.ok(storeSource.includes(signature), "session-store.ts missing documented member: " + signature);
    }
    // ADR-023 "no new exported names" for database.ts / session-store.ts.
    assert.deepEqual(
      [...collectExportNames(dbSource)].sort(),
      ["Database", "QueryExecutionResult", "SqlParameter", "SqlParams", "SqliteDatabase", "SqliteDatabaseOptions"],
    );
    assert.deepEqual([...collectExportNames(storeSource)].sort(), ["SqliteSessionStore", "SqliteSessionStoreOptions"]);
  });

  it("keeps contracts.md sections 5, 6 and 9 aligned with the Wave 02-D code", async () => {
    const contractsDoc = await read("docs/architecture/contracts.md");
    const reservedLine = contractsDoc.split(/\r?\n/).find((line) => line.includes("Wave 01 reserves `nexus.core.*`"));
    assert.ok(reservedLine !== undefined, "contracts.md section 5 reserved keys line must exist");
    assert.match(reservedLine as string, /`sessions`/, "reserved service keys must list `sessions`");
    assert.match(reservedLine as string, /`providerRuntime`/, "reserved service keys must keep `providerRuntime`");

    for (const term of [
      "createSessionStoreModule",
      "nexus.core.sessions",
      "getSessionStore",
      "createKernelComposition",
      "does not own or close the `Database`",
      "AgentSessionBridge",
      "nexus.provider.request.{started,completed,failed}",
      "nexus.agent.run.started",
      "SqliteSessionStore",
      "busyTimeoutMs",
      "retryDelayMs",
      "readTransaction",
      "BEGIN DEFERRED",
      "ADR-021",
      "ADR-022",
      "ADR-023",
    ]) {
      assert.ok(contractsDoc.includes(term), "contracts.md must document " + term);
    }

    for (const suite of [
      "packages/core/test/session-composition.test.ts",
      "packages/core/test/runtime-events.test.ts",
      "packages/core/test/agent-session-bridge.test.ts",
      "packages/infrastructure/test/session-concurrency.test.ts",
    ]) {
      assert.ok(contractsDoc.includes(suite), "contracts.md section 9 must reference " + suite);
    }
  });

  it("keeps the docs/wave-02d documents consistent with the shipped code and test counts", async () => {
    const files = await readdir(new URL("docs/wave-02d/", ROOT));
    for (const name of ["session-wiring.md", "runtime-events.md", "concurrency-hardening.md"]) {
      assert.ok(files.includes(name), "docs/wave-02d/" + name + " must exist");
    }

    const wiring = await read("docs/wave-02d/session-wiring.md");
    for (const term of [
      'SESSION_STORE_SERVICE_KEY = "nexus.core.sessions"',
      'SESSION_STORE_MODULE_ID = "nexus.core.sessions"',
      "createSessionStoreModule",
      "registerSessionComposition",
      "getSessionStore",
      "CompositionOptions",
      "migrateSessions",
      "composition.ts` keeps exactly its two existing exports",
    ]) {
      assert.ok(wiring.includes(term), "session-wiring.md must document " + term);
    }
    const compositionNames = collectExportNames(await read("packages/core/src/composition.ts"));
    assert.deepEqual([...compositionNames].sort(), ["createKernelComposition", "getProviderRuntime"]);

    const events = await read("docs/wave-02d/runtime-events.md");
    for (const term of [
      "ProviderEventTypes",
      "AgentRunEventPayload",
      "SessionEventPayload",
      "AgentSessionBridge",
      "Best-effort emission",
      "18 tests",
      "11 tests",
    ]) {
      assert.ok(events.includes(term), "runtime-events.md must document " + term);
    }
    assert.equal(countIts(await read("packages/core/test/runtime-events.test.ts")), 18, "runtime-events.test.ts test count");
    assert.equal(
      countIts(await read("packages/core/test/agent-session-bridge.test.ts")),
      11,
      "agent-session-bridge.test.ts test count",
    );

    const concurrency = await read("docs/wave-02d/concurrency-hardening.md");
    for (const term of [
      "busyTimeoutMs",
      "foreignKeys",
      "retries",
      "retryDelayMs",
      "readTransaction",
      "isSqliteBusyError",
      "no new exported names",
    ]) {
      assert.ok(concurrency.includes(term), "concurrency-hardening.md must document " + term);
    }
  });
});
