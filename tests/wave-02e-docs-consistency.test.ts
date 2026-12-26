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

describe("Wave 02-E documentation consistency: ADR index", () => {
  it("contains ADR-001..ADR-026 rows, all Accepted, with Wave 02-E entries and files", async () => {
    const index = await read("docs/architecture/adr/README.md");
    const rows = [...index.matchAll(/^\|\s*ADR-(\d{3})\s*\|(.+)$/gm)].map((match) => ({
      number: Number(match[1]),
      row: match[2] ?? "",
    }));
    const numbers = rows.map((entry) => entry.number);
    for (let n = 1; n <= 26; n += 1) {
      assert.ok(numbers.includes(n), "ADR index must contain ADR-" + String(n).padStart(3, "0"));
    }
    for (const entry of rows) {
      assert.ok(entry.row.includes("Accepted"), "ADR-" + String(entry.number).padStart(3, "0") + " must be Accepted");
    }
    for (const { number, terms } of [
      { number: 24, terms: ["routing", "echo"] },
      { number: 25, terms: ["session", "doctor"] },
      { number: 26, terms: ["AgentRunner"] },
    ]) {
      const row = rows.find((entry) => entry.number === number);
      assert.ok(row !== undefined, "missing ADR-" + String(number));
      for (const term of terms) {
        assert.ok(row.row.includes(term), "ADR-" + String(number) + " row must mention " + term);
      }
      assert.ok(row.row.includes("Wave 02-E"), "ADR-" + String(number) + " row must be tagged Wave 02-E");
    }

    const adrFiles = await readdir(new URL("docs/architecture/adr/", ROOT));
    for (const number of [24, 25, 26]) {
      const prefix = "ADR-" + String(number).padStart(3, "0") + "-";
      assert.ok(
        adrFiles.some((name) => name.startsWith(prefix) && name.endsWith(".md")),
        "missing ADR file for " + prefix,
      );
    }
  });
});

describe("Wave 02-E documentation consistency: ADRs vs implemented code", () => {
  it("keeps ADR-024 aligned with provider routing, echo provider and event wiring", async () => {
    const adr = await read("docs/architecture/adr/ADR-024-provider-routing-and-reference-adapter.md");
    for (const term of [
      "setDefaultProvider",
      "defaultProvider",
      "resolveRoute",
      "routes()",
      "refreshAllModels",
      "refreshErrors",
      "attachEvents",
      "invalid-request",
      "echo.echo-provider",
      "echoProviderDescriptor",
      "createEchoProviderFactory",
      "echo-small",
      "echo-large",
      "8192",
      "32768",
      "chat.completion",
      "1.1.0",
      "providerEvents",
      "wireProviderEvents",
    ]) {
      assert.ok(adr.includes(term), "ADR-024 must document " + term);
    }

    const providerSource = await read("packages/core/src/provider-runtime.ts");
    for (const member of [
      "setDefaultProvider",
      "defaultProvider",
      "resolveRoute",
      "routes",
      "refreshAllModels",
      "refreshErrors",
      "attachEvents",
      "defaultProvider?: string",
    ]) {
      assert.ok(providerSource.includes(member), "provider-runtime.ts missing " + member);
    }
    const echoSource = await read("packages/cli/src/providers/echo-provider.ts");
    for (const term of [
      "echo.echo-provider",
      "echo-small",
      "echo-large",
      "8192",
      "32768",
      "1.1.0",
      "chat.completion",
      "echoProviderDescriptor",
      "createEchoProviderFactory",
    ]) {
      assert.ok(echoSource.includes(term), "echo-provider.ts missing " + term);
    }
    assert.ok(echoSource.includes('contractVersion: ECHO_CONTRACT_VERSION'));
    const compositionSource = await read("packages/core/src/session-composition.ts");
    assert.ok(compositionSource.includes("providerEvents"));
    assert.ok(compositionSource.includes("wireProviderEvents"));
  });

  it("keeps ADR-025 aligned with the CLI session commands and doctor check", async () => {
    const adr = await read("docs/architecture/adr/ADR-025-cli-session-commands.md");
    for (const term of [
      "list",
      "show",
      "append",
      "checkpoint",
      "resume",
      "archive",
      "restore",
      "session-store",
      "NEXUS_DB",
      "ConfigService",
      "migrations: applied",
      "error: <code> <message>",
      "NEXUS_VALIDATION",
      "NEXUS_SESSION",
      "SqliteSessionStore",
      "infrastructureMigrations",
      "runCli",
      "SQLite",
    ]) {
      assert.ok(adr.includes(term), "ADR-025 must document " + term);
    }

    const cliSource = await read("packages/cli/src/index.ts");
    for (const term of [
      'case "list"',
      'case "show"',
      'case "append"',
      'case "checkpoint"',
      'case "resume"',
      'case "archive"',
      'case "restore"',
      "session-store",
      "resolveDefaultDbPath",
      "ConfigService",
      "migrations: applied",
      "formatSessionError",
      "SqliteSessionStore",
      "infrastructureMigrations",
      "export async function runCli",
    ]) {
      assert.ok(cliSource.includes(term), "packages/cli/src/index.ts missing " + term);
    }
    assert.match(cliSource, /error: \$\{normalized\.code\} \$\{normalized\.message\}/);
    assert.ok(cliSource.includes('config.get<unknown>("db")'), "NEXUS_DB must be read via ConfigService");
  });

  it("keeps ADR-026 aligned with AgentRunner exports and behavior names", async () => {
    const adr = await read("docs/architecture/adr/ADR-026-agent-run-orchestration.md");
    for (const term of [
      "AgentRunner",
      "AgentRunResult",
      "checkpointEvery",
      "checkpointState",
      "correlationId",
      "context.services.provider",
      "beginRun",
      "checkpoint",
      "agent runner session message failed",
      "agent runner session checkpoint failed",
      "ValidationError",
      "run",
    ]) {
      assert.ok(adr.includes(term), "ADR-026 must document " + term);
    }

    const runnerSource = await read("packages/core/src/agent-runner.ts");
    const names = collectExportNames(runnerSource);
    for (const name of [
      "AgentRunner",
      "AgentRunnerOptions",
      "AgentRunInput",
      "AgentRunnerRunOptions",
      "AgentRunResult",
      "AgentRunStatus",
    ]) {
      assert.ok(names.has(name), "agent-runner.ts missing export " + name);
    }
    for (const term of [
      "checkpointEvery",
      "checkpointState",
      "agent runner session message failed",
      "agent runner session checkpoint failed",
      "context.services",
      "beginRun",
      "checkpoint",
    ]) {
      assert.ok(runnerSource.includes(term), "agent-runner.ts missing " + term);
    }
  });
});

describe("Wave 02-E documentation consistency: contracts test map and wave-02e docs", () => {
  it("lists every Wave 02-E suite in contracts.md section 9 and every listed file exists", async () => {
    const contracts = await read("docs/architecture/contracts.md");
    const section9 = contracts.slice(contracts.indexOf("## 9. Contract tests"));
    const suites = [
      "packages/core/test/provider-routing.test.ts",
      "packages/cli/test/echo-provider.test.ts",
      "packages/cli/test/session-commands.test.ts",
      "packages/core/test/agent-runner.test.ts",
      "tests/wave-02e-boundaries.test.ts",
    ];
    for (const suite of suites) {
      assert.ok(section9.includes(suite), "contracts.md section 9 must list " + suite);
      assert.ok(await exists(suite), "suite listed in contracts.md must exist: " + suite);
    }
    assert.ok(section9.includes("Wave 02-E"), "contracts.md section 9 must have Wave 02-E rows");
  });

  it("keeps docs/wave-02e/provider-routing.md aligned with implemented names", async () => {
    const doc = await read("docs/wave-02e/provider-routing.md");
    for (const term of [
      "ProviderRuntime",
      "attachEvents",
      "setDefaultProvider",
      "defaultProvider",
      "resolveRoute",
      "routes",
      "refreshAllModels",
      "refreshErrors",
      "providerEvents",
      "wireProviderEvents",
      "echoProviderDescriptor",
      "createEchoProviderFactory",
      "echo.echo-provider",
      "echo-small",
      "echo-large",
      "8192",
      "32768",
      "chat.completion",
      "1.1.0",
    ]) {
      assert.ok(doc.includes(term), "docs/wave-02e/provider-routing.md must mention " + term);
    }
    const providerSource = await read("packages/core/src/provider-runtime.ts");
    for (const member of ["attachEvents", "setDefaultProvider", "defaultProvider", "resolveRoute", "routes", "refreshAllModels", "refreshErrors"]) {
      assert.ok(providerSource.includes(member), "documented ProviderRuntime member missing: " + member);
    }
  });

  it("keeps docs/wave-02e/cli-sessions.md aligned with implemented commands and flags", async () => {
    const doc = await read("docs/wave-02e/cli-sessions.md");
    const cliSource = await read("packages/cli/src/index.ts");
    for (const subcommand of ["list", "show", "append", "checkpoint", "resume", "archive", "restore"]) {
      assert.ok(doc.includes(subcommand), "cli-sessions.md must document " + subcommand);
      assert.ok(cliSource.includes('case "' + subcommand + '"'), "CLI missing subcommand " + subcommand);
    }
    for (const term of [
      "--json",
      "--db",
      "--role",
      "--text",
      "--state",
      "--from-sequence",
      "session-store",
      "NEXUS_DB",
      "migrations: applied",
      "error: <code> <message>",
      "runCli",
    ]) {
      assert.ok(doc.includes(term), "cli-sessions.md must document " + term);
    }
    for (const flag of ["json", "db", "role", "text", "state", "from-sequence"]) {
      assert.ok(cliSource.includes(flag), "CLI missing flag " + flag);
    }
  });

  it("keeps docs/wave-02e/agent-runner.md aligned with the AgentRunner implementation", async () => {
    const doc = await read("docs/wave-02e/agent-runner.md");
    const runnerSource = await read("packages/core/src/agent-runner.ts");
    for (const term of [
      "AgentRunner",
      "AgentRunnerOptions",
      "AgentRunInput",
      "AgentRunnerRunOptions",
      "AgentRunResult",
      "AgentRunStatus",
      "checkpointEvery",
      "checkpointState",
      "sessionId",
      "metadata",
      "correlationId",
      "checkpointIds",
      "beginRun",
      "checkpoint",
    ]) {
      assert.ok(doc.includes(term), "agent-runner.md must document " + term);
      assert.ok(runnerSource.includes(term), "agent-runner.ts missing documented name " + term);
    }
  });
});
