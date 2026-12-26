import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { describe, it } from "node:test";

const ROOT = new URL("../", import.meta.url);

async function read(relativePath: string): Promise<string> {
  return readFile(new URL(relativePath, ROOT), "utf8");
}

async function exists(relativePath: string): Promise<boolean> {
  try {
    await readFile(new URL(relativePath, ROOT), "utf8");
    return true;
  } catch {
    return false;
  }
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

describe("Wave 03 documentation consistency: ADR index and files", () => {
  it("contains ADR-001..ADR-029 rows (all Accepted), Wave 03 rows and matching files", async () => {
    const index = await read("docs/architecture/adr/README.md");
    const rows = [...index.matchAll(/^\|\s*ADR-(\d{3})\s*\|(.+)$/gm)].map((match) => ({
      number: Number(match[1]),
      row: match[2] ?? "",
    }));
    const numbers = new Set(rows.map((entry) => entry.number));
    for (let n = 1; n <= 29; n += 1) {
      assert.ok(numbers.has(n), "ADR index must contain ADR-" + String(n).padStart(3, "0"));
    }
    for (const entry of rows) {
      assert.ok(
        entry.row.includes("Accepted"),
        "ADR-" + String(entry.number).padStart(3, "0") + " must be Accepted",
      );
    }
    for (const { number, terms } of [
      { number: 27, terms: ["run", "session"] },
      { number: 28, terms: ["Stream framing"] },
      { number: 29, terms: ["Observability bridge"] },
    ]) {
      const row = rows.find((entry) => entry.number === number);
      assert.ok(row !== undefined, "missing ADR-" + String(number));
      for (const term of terms) {
        assert.ok(row.row.includes(term), "ADR-" + String(number) + " row must mention " + term);
      }
      assert.ok(row.row.includes("Wave 03"), "ADR-" + String(number) + " row must be tagged Wave 03");
    }

    const adrFiles = await readdir(new URL("docs/architecture/adr/", ROOT));
    for (let n = 1; n <= 29; n += 1) {
      const prefix = "ADR-" + String(n).padStart(3, "0") + "-";
      assert.ok(
        adrFiles.some((name) => name.startsWith(prefix) && name.endsWith(".md")),
        "missing ADR file for " + prefix,
      );
    }
  });
});

describe("Wave 03 documentation consistency: ADRs vs implemented code", () => {
  it("keeps ADR-027 aligned with product.ts, the run command and session create/delete", async () => {
    const adr = await read("docs/architecture/adr/ADR-027-product-run-command.md");
    for (const term of [
      "packages/cli/src/product.ts",
      "nexus run",
      "--agent",
      "--session",
      "--db",
      "--model",
      "--timeout",
      "--json",
      "--no-session",
      "createProductRunStack",
      "ProviderRuntime",
      "AgentRunner",
      "AgentSessionBridge",
      "echo.agent",
      "echo.echo-provider",
      "NEXUS_DB",
      "NEXUS_LOG_LEVEL",
      "session create",
      "session delete",
      "NEXUS_VALIDATION",
      "NEXUS_SESSION",
      "NotFoundError",
      "60",
    ]) {
      assert.ok(adr.includes(term), "ADR-027 must document " + term);
    }

    const productSource = await read("packages/cli/src/product.ts");
    const names = collectExportNames(productSource);
    for (const name of [
      "ProductCliIo",
      "runProductRunCommand",
      "runSessionCreateCommand",
      "runSessionDeleteCommand",
    ]) {
      assert.ok(names.has(name), "product.ts missing export " + name);
    }
    for (const term of [
      "createProductRunStack",
      "TASK_TITLE_LIMIT = 60",
      "RUN_FLAGS",
      "SESSION_CREATE_FLAGS",
      "SESSION_DELETE_FLAGS",
      "no-session",
      "createEchoProviderFactory",
      "defaultProvider: ECHO_PROVIDER_ID",
      "resolveRoute(options.modelRoute)",
      "AgentSessionBridge",
      "AgentRunner",
      "SqliteSessionStore",
      "infrastructureMigrations",
      '"log_level"',
      '"db"',
      "config.get<unknown>",
    ]) {
      assert.ok(productSource.includes(term), "product.ts missing " + term);
    }
    const cliSource = await read("packages/cli/src/index.ts");
    for (const term of [
      'case "run"',
      "runProductRunCommand",
      "runSessionCreateCommand",
      "runSessionDeleteCommand",
      'case "create"',
      'case "delete"',
      "runProductRunCommand",
    ]) {
      assert.ok(cliSource.includes(term), "packages/cli/src/index.ts missing " + term);
    }

    const doc = await read("docs/wave-03/product-command.md");
    for (const term of [
      "nexus run",
      "--agent",
      "--session",
      "--db",
      "--model",
      "--timeout",
      "--json",
      "--no-session",
      "session create",
      "session delete",
      "echo.agent",
      "echo.echo-provider",
      "createEchoProviderFactory",
      "ProviderRuntime",
      "resolveRoute",
      "AgentRunner",
      "AgentSessionBridge",
      "ConfigService",
      "SqliteDatabase",
      "SqliteSessionStore",
      "NEXUS_DB",
      "NEXUS_LOG_LEVEL",
      "60",
    ]) {
      assert.ok(doc.includes(term), "docs/wave-03/product-command.md must mention " + term);
    }
  });

  it("keeps ADR-028 aligned with stream-framing.ts and docs/wave-03/stream-framing.md", async () => {
    const adr = await read("docs/architecture/adr/ADR-028-stream-framing.md");
    const doc = await read("docs/wave-03/stream-framing.md");
    const source = await read("packages/core/src/stream-framing.ts");
    const names = collectExportNames(source);
    const expected = [
      "StreamFrameKind",
      "StreamFrame",
      "StreamFramingOptions",
      "FrameBufferResult",
      "createFrameStream",
      "createFrameBuffer",
      "cancelFrames",
      "isTerminalFrame",
      "frameText",
    ];
    for (const name of expected) {
      assert.ok(names.has(name), "stream-framing.ts missing export " + name);
      assert.ok(adr.includes(name), "ADR-028 must document " + name);
      assert.ok(doc.includes(name), "docs/wave-03/stream-framing.md must document " + name);
    }
    for (const term of [
      "heartbeatMs",
      "highWaterMark",
      "clock",
      "ValidationError",
      "heartbeat",
      "cancel",
      "done",
      "error",
    ]) {
      assert.ok(source.includes(term), "stream-framing.ts missing " + term);
      assert.ok(adr.includes(term), "ADR-028 must document " + term);
      assert.ok(doc.includes(term), "docs/wave-03/stream-framing.md must document " + term);
    }
  });

  it("keeps ADR-029 aligned with observability-bridge.ts and docs/wave-03/observability-bridge.md", async () => {
    const adr = await read("docs/architecture/adr/ADR-029-observability-bridge.md");
    const doc = await read("docs/wave-03/observability-bridge.md");
    const source = await read("packages/core/src/observability-bridge.ts");
    const names = collectExportNames(source);
    for (const name of [
      "DEFAULT_OBSERVABILITY_PREFIXES",
      "DEFAULT_OBSERVABILITY_REDACT_KEYS",
      "OBSERVABILITY_PAYLOAD_SUMMARY_MAX_LENGTH",
      "ObservabilityBridgeOptions",
      "KernelObservabilityTarget",
      "KernelObservabilityBridgeOptions",
      "ObservabilityBridge",
      "createObservabilityBridge",
      "createKernelObservabilityBridge",
    ]) {
      assert.ok(names.has(name), "observability-bridge.ts missing export " + name);
    }
    for (const name of [
      "DEFAULT_OBSERVABILITY_PREFIXES",
      "DEFAULT_OBSERVABILITY_REDACT_KEYS",
      "OBSERVABILITY_PAYLOAD_SUMMARY_MAX_LENGTH",
      "ObservabilityBridge",
      "createObservabilityBridge",
      "createKernelObservabilityBridge",
    ]) {
      assert.ok(adr.includes(name), "ADR-029 must document " + name);
      assert.ok(doc.includes(name), "docs/wave-03/observability-bridge.md must document " + name);
    }
    for (const term of [
      "nexus.provider.requests",
      "nexus.provider.request.duration",
      "nexus.agent.runs",
      "nexus.session.messages",
      "nexus.session.checkpoints",
      "nexus.session.resumed",
      "nexus.observability.sink_errors",
      "payloadSummary",
      "[REDACTED]",
      "256",
      "causationId",
      "correlationId",
      "ValidationError",
    ]) {
      assert.ok(source.includes(term), "observability-bridge.ts missing " + term);
      assert.ok(adr.includes(term), "ADR-029 must document " + term);
      assert.ok(doc.includes(term), "docs/wave-03/observability-bridge.md must document " + term);
    }
    for (const key of ["prompt", "text", "content", "output", "apiKey", "authorization"]) {
      assert.ok(source.includes(key), "observability-bridge.ts missing redact key " + key);
      assert.ok(doc.includes(key), "docs/wave-03/observability-bridge.md must document redact key " + key);
    }
    assert.ok(source.includes("OBSERVABILITY_PAYLOAD_SUMMARY_MAX_LENGTH = 256"));
    assert.match(
      source,
      /firstNonEmptyString\(\s*payload\.correlationId,\s*payload\.runId,\s*event\.correlationId,?\s*\)/,
      "correlation precedence payload.correlationId > payload.runId > envelope.correlationId",
    );
  });
});

describe("Wave 03 documentation consistency: contracts test map and wave-03 docs", () => {
  it("lists the Wave 03 suites in contracts.md section 9 and every listed file exists", async () => {
    const contracts = await read("docs/architecture/contracts.md");
    const start = contracts.indexOf("## 9. Contract tests");
    assert.ok(start >= 0, "contracts.md must have section 9");
    const end = contracts.indexOf("## 10.", start);
    const section9 = end > start ? contracts.slice(start, end) : contracts.slice(start);
    const suites = [
      "packages/cli/test/product-command.test.ts",
      "packages/core/test/stream-framing.test.ts",
      "packages/core/test/observability-bridge.test.ts",
      "tests/wave-03-boundaries.test.ts",
    ];
    for (const suite of suites) {
      assert.ok(section9.includes(suite), "contracts.md section 9 must list " + suite);
      assert.ok(await exists(suite), "suite listed in contracts.md must exist: " + suite);
    }
    assert.ok(section9.includes("Wave 03"), "contracts.md section 9 must have Wave 03 rows");
  });

  it("ships the three Wave 03 feature docs under docs/wave-03", async () => {
    for (const doc of [
      "docs/wave-03/product-command.md",
      "docs/wave-03/stream-framing.md",
      "docs/wave-03/observability-bridge.md",
    ]) {
      assert.ok(await exists(doc), "missing Wave 03 doc " + doc);
    }
  });
});
