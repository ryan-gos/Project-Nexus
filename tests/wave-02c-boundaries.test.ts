import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import {
  AgentErrorCategories,
  AgentEventTypes,
  CoreEventTypes,
  ErrorCodes,
  ProviderErrorCategories,
  SessionEventTypes,
} from "@nexus/contracts";
import { PROVIDER_RUNTIME_SERVICE_KEY } from "@nexus/core";
import { sessionsMigration } from "@nexus/infrastructure";
import * as contractsApi from "@nexus/contracts";
import * as coreApi from "@nexus/core";
import * as infrastructureApi from "@nexus/infrastructure";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

async function readSource(path: string): Promise<string> {
  return await readFile(join(repoRoot, path), "utf8");
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await readSource(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

interface ImportEdge {
  specifier: string;
  typeOnly: boolean;
  line: number;
}

function extractImports(source: string): ImportEdge[] {
  const lines = source.split(/\r?\n/);
  const edges: ImportEdge[] = [];
  let buffer = "";
  let startLine = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const line = (lines[index] ?? "").trim();
    if (buffer === "") {
      if (!/^import\b/.test(line) && !/^export\s+(?:type\s+)?(?:\{|\*)/.test(line)) continue;
      startLine = index + 1;
      buffer = line;
    } else {
      buffer = buffer + " " + line;
    }
    const fromMatch = /\bfrom\s+["']([^"']+)["']/.exec(buffer);
    const sideEffectMatch = /^import\s+["']([^"']+)["']/.exec(buffer);
    const specifier =
      fromMatch !== null ? fromMatch[1] : sideEffectMatch !== null ? sideEffectMatch[1] : undefined;
    const localReexport = specifier === undefined && buffer.endsWith(";") && !/\bfrom\b/.test(buffer);
    if (specifier !== undefined || localReexport) {
      if (specifier !== undefined) {
        const typeOnly = /^(?:import|export)\s+type\b/.test(buffer);
        edges.push({ specifier, typeOnly, line: startLine });
      }
      buffer = "";
    }
  }
  return edges;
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

function toPosix(value: string): string {
  return value.split(sep).join("/");
}

async function collectTs(dir: string, files: string[]): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist") continue;
      await collectTs(full, files);
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      files.push(full);
    }
  }
}

// ---------------------------------------------------------------------------
// Wave 02-B public export snapshot (commit 02b5a74), embedded as constants.
// Do not depend on git at test runtime.
// ---------------------------------------------------------------------------

const WAVE_02B_BASELINE_EXPORTS: Record<string, readonly string[]> = {
  "packages/cli/src/index.ts": [
    "CliIo",
    "defaultCliIo",
    "USAGE",
    "runCli"
  ],
  "packages/cli/src/main.ts": [],
  "packages/contracts/src/agent.ts": [
    "AgentDescriptor",
    "TokenUsage",
    "FinishReasons",
    "FinishReason",
    "AgentRequest",
    "AgentResponse",
    "AgentRunOptions",
    "AgentAdapter",
    "AgentContext",
    "AgentFactory",
    "AgentProviderPort",
    "AgentStates",
    "AgentState",
    "ToolPermissions",
    "ToolPermission",
    "AgentToolDecision",
    "AgentToolPolicy",
    "AgentToolSpec",
    "AgentTaskInput",
    "AgentTaskOutput",
    "AgentExecutionContext",
    "AgentRunHandle",
    "AgentEventTypes",
    "AgentEventType"
  ],
  "packages/contracts/src/config.ts": [
    "ConfigIssue",
    "ConfigValidationResult",
    "ConfigValidator",
    "ConfigSnapshot",
    "ReadonlyConfig",
    "ConfigSectionDefinition"
  ],
  "packages/contracts/src/contract.ts": [
    "ContractDescriptor",
    "defineContract",
    "ContractRegistry",
    "ContractName",
    "CompatibilityReason",
    "CompatibilityResult",
    "evaluateCompatibility",
    "assertContractCompatible",
    "CompatibilityStatus",
    "CompatibilityEntry",
    "CompatibilityMatrix",
    "defineCompatibilityMatrix",
    "findCompatibility",
    "isSupportedVersion",
    "DefaultCompatibilityMatrix",
    "DomainContractName",
    "DOMAIN_CONTRACT_NAMES",
    "DomainCompatibilityReason",
    "DomainCompatibilityResult",
    "DomainVersionRegistration",
    "DomainContractResolution",
    "DomainContractRegistry",
    "evaluateDomainCompatibility",
    "assertDomainContractCompatible"
  ],
  "packages/contracts/src/errors.ts": [
    "ErrorCodes",
    "ErrorCode",
    "SerializedNexusError",
    "NexusErrorOptions",
    "NexusErrorDetailsOptions",
    "NexusError",
    "toNexusError",
    "ValidationError",
    "NotFoundError",
    "ConflictError",
    "LifecycleError",
    "ConfigError",
    "ModuleError",
    "ProviderError",
    "WorkspaceError",
    "DatabaseError",
    "MigrationError",
    "ContractError",
    "DependencyError",
    "AgentError",
    "SessionError"
  ],
  "packages/contracts/src/events.ts": [
    "NexusEvent",
    "EventOptions",
    "EventHandler",
    "Unsubscribe",
    "EventPublisher",
    "EventSubscriber",
    "NexusEventBus",
    "NexusEventMap",
    "eventMatches",
    "CoreEventTypes",
    "CoreEventType",
    "KernelEventPayload",
    "ModuleEventPayload",
    "ProviderEventPayload",
    "WorkspaceEventPayload"
  ],
  "packages/contracts/src/id.ts": [
    "createId"
  ],
  "packages/contracts/src/index.ts": [],
  "packages/contracts/src/logger.ts": [
    "LogLevels",
    "LogLevel",
    "LogFields",
    "LogRecord",
    "Logger",
    "logLevelWeight",
    "shouldLog",
    "isLogLevel"
  ],
  "packages/contracts/src/module.ts": [
    "ModuleStates",
    "ModuleState",
    "MODULE_ID_PATTERN",
    "ModuleDescriptor",
    "ModuleContext",
    "NexusModule"
  ],
  "packages/contracts/src/observability.ts": [
    "DiagnosticSeverities",
    "DiagnosticSeverity",
    "DiagnosticEntryInput",
    "DiagnosticRecord",
    "DiagnosticSink",
    "MetricLabels",
    "MetricsRecorder"
  ],
  "packages/contracts/src/provider.ts": [
    "CapabilityDescriptor",
    "CapabilityRegistry",
    "ProviderDeprecation",
    "ProviderDescriptor",
    "ProviderHealthStatuses",
    "ProviderHealthStatus",
    "ProviderHealth",
    "ProviderContext",
    "ProviderAdapter",
    "ProviderFactory",
    "ModelId",
    "ModelRef",
    "ModelCapabilityDescriptor",
    "ModelMetadata",
    "ProviderContentPart",
    "ProviderMessageRoles",
    "ProviderMessageRole",
    "ProviderMessage",
    "ToolDefinition",
    "ToolCall",
    "ToolCallResult",
    "ProviderTokenUsage",
    "ProviderRequest",
    "ProviderFinishReasons",
    "ProviderFinishReason",
    "ProviderResponse",
    "ProviderErrorCategories",
    "ProviderErrorCategory",
    "ProviderStreamEvent",
    "ProviderInvokeOptions"
  ],
  "packages/contracts/src/services.ts": [
    "ServiceRegistry"
  ],
  "packages/contracts/src/session.ts": [
    "SessionRoles",
    "SessionRole",
    "SessionStatuses",
    "SessionStatus",
    "SessionDescriptor",
    "SessionMessage",
    "CreateSessionInput",
    "AppendMessageInput",
    "SessionStore",
    "SessionCheckpoint",
    "ResumeOptions",
    "ResumeResult",
    "SessionEventTypes",
    "SessionEventType"
  ],
  "packages/contracts/src/version.ts": [
    "NEXUS_VERSION",
    "CONTRACT_VERSION",
    "SemVer",
    "ParsedSemVer",
    "isSemVer",
    "parseSemVer",
    "compareSemVer",
    "isVersionCompatible"
  ],
  "packages/core/src/agent-runtime.ts": [
    "AgentStateTransitions",
    "isAgentState",
    "assertAgentTransition",
    "AgentStateMachine",
    "AgentRunCreateOptions",
    "AgentRunController",
    "createAgentRun",
    "AGENT_ID_PATTERN",
    "AgentFactoryRegistrationOptions",
    "AgentRegistryDeps",
    "AgentRegistry",
    "evaluateToolPermission",
    "DefaultAgentToolPolicy",
    "assertToolAllowed",
    "AgentRuntimeOptions",
    "AgentRuntimeRunOptions",
    "AgentRuntime"
  ],
  "packages/core/src/config.ts": [
    "ConfigServiceOptions",
    "ConfigService"
  ],
  "packages/core/src/core-config.ts": [
    "CoreConfig",
    "CORE_CONFIG_KEY",
    "CORE_CONFIG_VERSION",
    "coreConfigDefinition"
  ],
  "packages/core/src/event-bus.ts": [
    "EventBusOptions",
    "EventBus"
  ],
  "packages/core/src/index.ts": [],
  "packages/core/src/kernel.ts": [
    "KernelOptions",
    "ModuleHealth",
    "KernelHealth",
    "NexusKernel"
  ],
  "packages/core/src/lifecycle.ts": [
    "KernelStates",
    "KernelState",
    "LifecycleListener",
    "LifecycleMachine",
    "canTransitionModule",
    "assertModuleTransition"
  ],
  "packages/core/src/module-registry.ts": [
    "validateModuleDefinition",
    "ModuleRegistry"
  ],
  "packages/core/src/provider-registry.ts": [
    "CapabilitySet",
    "ProviderRegistryDeps",
    "ProviderRegistry"
  ],
  "packages/core/src/provider-runtime.ts": [
    "ProviderRequestValidationIssue",
    "validateProviderRequest",
    "invokeProvider",
    "collectProviderStream",
    "ProviderRuntimeRegistry",
    "ProviderRuntimeOptions",
    "PROVIDER_RUNTIME_MODULE_ID",
    "PROVIDER_RUNTIME_SERVICE_KEY",
    "ProviderRuntime",
    "createProviderRuntimeModule"
  ],
  "packages/core/src/services.ts": [
    "ServiceContainer"
  ],
  "packages/core/src/session-runtime.ts": [
    "SessionStateTransitions",
    "isSessionStatus",
    "assertSessionTransition",
    "SessionStateMachine",
    "InMemorySessionStoreOptions",
    "InMemorySessionStore"
  ],
  "packages/core/src/workspace.ts": [
    "WORKSPACE_MANIFEST_FILE",
    "WORKSPACE_FILES_DIR",
    "WORKSPACE_SCHEMA_VERSION",
    "WorkspaceManifest",
    "CreateWorkspaceOptions",
    "parseWorkspaceManifest",
    "Workspace",
    "WorkspaceServiceDeps",
    "WorkspaceService"
  ],
  "packages/infrastructure/src/config-store.ts": [
    "CONFIG_SCHEMA_VERSION",
    "ConfigStoreFile",
    "ConfigMigration",
    "ConfigStoreOptions",
    "ConfigStore",
    "parseEnvConfig"
  ],
  "packages/infrastructure/src/database.ts": [
    "SqlParameter",
    "SqlParams",
    "QueryExecutionResult",
    "Database",
    "SqliteDatabaseOptions",
    "SqliteDatabase"
  ],
  "packages/infrastructure/src/diagnostics.ts": [
    "DiagnosticCollectorOptions",
    "CaptureContext",
    "DiagnosticCollector"
  ],
  "packages/infrastructure/src/index.ts": [],
  "packages/infrastructure/src/logger.ts": [
    "LogSink",
    "LoggerOptions",
    "StructuredLogger",
    "ConsoleSinkOptions",
    "createConsoleSink",
    "MemoryLogSink",
    "createMemorySink",
    "createLogger"
  ],
  "packages/infrastructure/src/metrics.ts": [
    "CounterSnapshot",
    "GaugeSnapshot",
    "HistogramSnapshot",
    "MetricsSnapshot",
    "MetricsRegistry"
  ],
  "packages/infrastructure/src/migrations.ts": [
    "MIGRATIONS_TABLE",
    "Migration",
    "AppliedMigration",
    "MigrationPlan",
    "MigrationStatus",
    "defineMigration",
    "checksumMigration",
    "Migrator"
  ],
  "packages/infrastructure/src/migrations/0001-baseline.ts": [
    "baselineMigration",
    "infrastructureMigrations"
  ]
};

const WAVE_02C_NEW_FILES: Record<string, readonly string[]> = {
  "packages/core/src/composition.ts": ["createKernelComposition", "getProviderRuntime"],
  "packages/infrastructure/src/session-store.ts": ["SqliteSessionStore", "SqliteSessionStoreOptions"],
  "packages/infrastructure/src/migrations/0002-sessions.ts": ["sessionsMigration"],
};

// Additive public exports expected on top of the 02b5a74 baseline: Wave 02-C plus the
// approved additive Wave 02-D runtime domain event contracts.
const WAVE_02C_EXPECTED_ADDITIONS: Record<string, readonly string[]> = {
  "packages/contracts/src/errors.ts": ["AgentErrorCategories", "AgentErrorCategory"],
  "packages/contracts/src/agent.ts": [
    "AgentRunEventBase",
    "AgentRunStartedEventPayload",
    "AgentRunSucceededEventPayload",
    "AgentRunFailedEventPayload",
    "AgentRunCancelledEventPayload",
    "AgentRunEventPayload",
  ],
  "packages/contracts/src/provider.ts": [
    "ProviderEventTypes",
    "ProviderEventType",
    "ProviderRequestMethod",
    "ProviderRequestOutcome",
    "ProviderRequestEventBase",
    "ProviderRequestStartedEventPayload",
    "ProviderRequestCompletedEventPayload",
    "ProviderRequestFailedEventPayload",
    "ProviderRequestEventPayload",
  ],
  "packages/contracts/src/session.ts": [
    "SessionCreatedEventPayload",
    "SessionArchivedEventPayload",
    "SessionMessageAppendedEventPayload",
    "SessionCheckpointSavedEventPayload",
    "SessionResumedEventPayload",
    "SessionEventPayload",
  ],
};

const CORE_INDEX_MODULES = [
  "services",
  "lifecycle",
  "event-bus",
  "config",
  "core-config",
  "module-registry",
  "provider-registry",
  "provider-runtime",
  "workspace",
  "kernel",
  "agent-runtime",
  "session-runtime",
] as const;

const CONTRACTS_INDEX_MODULES = [
  "version",
  "errors",
  "logger",
  "observability",
  "services",
  "config",
  "events",
  "module",
  "provider",
  "agent",
  "session",
  "contract",
  "id",
] as const;

const INFRASTRUCTURE_INDEX_MODULES = [
  "logger",
  "config-store",
  "database",
  "migrations",
  "migrations/0001-baseline",
  "migrations/0002-sessions",
  "session-store",
  "diagnostics",
  "metrics",
] as const;

// ===========================================================================
// Additive-only public API vs Wave 02-B baseline (commit 02b5a74)
// ===========================================================================

describe("Wave 02-C additive-only public API vs Wave 02-B baseline", () => {
  it("keeps every baseline export of every package (removed/renamed = 0) and adds only the expected Wave 02-C/02-D exports", async () => {
    for (const [file, baselineNames] of Object.entries(WAVE_02B_BASELINE_EXPORTS)) {
      const current = collectExportNames(await readSource(file));
      const removed = baselineNames.filter((name) => !current.has(name));
      assert.deepEqual(removed, [], file + " removed or renamed baseline exports: " + removed.join(", "));
      const baselineSet = new Set(baselineNames);
      const additions = [...current].filter((name) => !baselineSet.has(name)).sort();
      const expected = [...(WAVE_02C_EXPECTED_ADDITIONS[file] ?? [])].sort();
      assert.deepEqual(additions, expected, file + " unexpected Wave 02-C public exports");
    }
  });

  it("adds the expected Wave 02-C modules and exports (SqliteSessionStore, sessionsMigration, composition, AgentErrorCategories)", async () => {
    for (const [file, expected] of Object.entries(WAVE_02C_NEW_FILES)) {
      assert.equal(await pathExists(file), true, file + " must exist");
      const current = collectExportNames(await readSource(file));
      assert.deepEqual([...current].sort(), [...expected].sort(), file + " exports");
    }

    const errorSource = await readSource("packages/contracts/src/errors.ts");
    assert.match(errorSource, /export const AgentErrorCategories = \[/);
    assert.match(errorSource, /export type AgentErrorCategory = \(typeof AgentErrorCategories\)\[number\]/);

    const kernelSource = await readSource("packages/core/src/kernel.ts");
    assert.match(kernelSource, /readonly providerRuntime:\s*ProviderRuntime/);
    assert.match(kernelSource, /providerRuntime\?:\s*boolean/);
    const compositionSource = await readSource("packages/core/src/composition.ts");
    assert.match(compositionSource, /export function createKernelComposition/);
    assert.match(compositionSource, /export function getProviderRuntime/);

    assert.equal(typeof coreApi.createKernelComposition, "function");
    assert.equal(typeof coreApi.getProviderRuntime, "function");
    assert.equal(typeof infrastructureApi.SqliteSessionStore, "function");
    assert.equal(infrastructureApi.sessionsMigration?.id, "0002_sessions");
    assert.equal(sessionsMigration.id, "0002_sessions");
    assert.ok(Array.isArray(contractsApi.AgentErrorCategories));
    assert.deepEqual([...AgentErrorCategories], [
      "invalid-transition",
      "cancelled",
      "timeout",
      "agent-failed",
      "tool-denied",
    ]);
    assert.equal(coreApi.PROVIDER_RUNTIME_SERVICE_KEY, "nexus.core.providerRuntime");
    assert.equal(PROVIDER_RUNTIME_SERVICE_KEY, "nexus.core.providerRuntime");
  });

  it("keeps all baseline index re-exports and adds the Wave 02-C module re-exports", async () => {
    const coreIndex = await readSource("packages/core/src/index.ts");
    for (const moduleName of CORE_INDEX_MODULES) {
      assert.ok(coreIndex.includes('export * from "./' + moduleName + '.js";'), "core index must keep " + moduleName);
    }
    assert.ok(coreIndex.includes('export * from "./composition.js";'), "core index must re-export composition.js");

    const contractsIndex = await readSource("packages/contracts/src/index.ts");
    for (const moduleName of CONTRACTS_INDEX_MODULES) {
      assert.ok(
        contractsIndex.includes('export * from "./' + moduleName + '.js";'),
        "contracts index must re-export " + moduleName,
      );
    }

    const infrastructureIndex = await readSource("packages/infrastructure/src/index.ts");
    for (const moduleName of INFRASTRUCTURE_INDEX_MODULES) {
      assert.ok(
        infrastructureIndex.includes('export * from "./' + moduleName + '.js";'),
        "infrastructure index must re-export " + moduleName,
      );
    }
  });
});

// ===========================================================================
// Dependency direction, package boundaries and acyclicity
// ===========================================================================

describe("Wave 02-C dependency direction and acyclicity", () => {
  it("keeps session-store.ts on @nexus/contracts + local infrastructure modules only", async () => {
    const edges = extractImports(await readSource("packages/infrastructure/src/session-store.ts"));
    const external = [...new Set(edges.filter((edge) => !edge.specifier.startsWith(".")).map((edge) => edge.specifier))];
    assert.deepEqual(external, ["@nexus/contracts"], "session-store.ts may only import @nexus/contracts externally");
    const local = [...new Set(edges.filter((edge) => edge.specifier.startsWith(".")).map((edge) => edge.specifier))];
    assert.deepEqual(local, ["./database.js"], "session-store.ts must depend on the Database interface only");
    for (const edge of edges) {
      assert.equal(
        /@nexus\/(core|cli)|node:sqlite/.test(edge.specifier),
        false,
        "session-store.ts:" + edge.line + " must not import " + edge.specifier,
      );
    }
  });

  it("keeps migrations 0002_sessions and 0001_baseline local and infrastructure-internal", async () => {
    const migrationEdges = extractImports(await readSource("packages/infrastructure/src/migrations/0002-sessions.ts"));
    assert.deepEqual([...new Set(migrationEdges.map((edge) => edge.specifier))], ["../migrations.js"]);
    const baselineEdges = extractImports(await readSource("packages/infrastructure/src/migrations/0001-baseline.ts"));
    assert.deepEqual(
      [...new Set(baselineEdges.map((edge) => edge.specifier))].sort(),
      ["../migrations.js", "./0002-sessions.js", "./0003-session-revisions.js"],
    );
    const indexEdges = extractImports(await readSource("packages/infrastructure/src/index.ts"));
    for (const edge of indexEdges) {
      assert.ok(edge.specifier.startsWith("./") && edge.specifier.endsWith(".js"), "infrastructure index edge " + edge.specifier);
    }
  });

  it("keeps core composition.ts and kernel.ts imports inside the allowed direction", async () => {
    const compositionEdges = extractImports(await readSource("packages/core/src/composition.ts"));
    for (const edge of compositionEdges) {
      assert.ok(edge.specifier.startsWith("./") && edge.specifier.endsWith(".js"), "composition.ts may only use core-local imports, found " + edge.specifier);
    }
    assert.ok(compositionEdges.some((edge) => edge.specifier === "./kernel.js"), "composition.ts must compose NexusKernel");
    assert.ok(compositionEdges.some((edge) => edge.specifier === "./provider-runtime.js"), "composition.ts must use ProviderRuntime");

    const kernelEdges = extractImports(await readSource("packages/core/src/kernel.ts"));
    for (const edge of kernelEdges) {
      if (edge.specifier.startsWith(".")) {
        assert.ok(edge.specifier.endsWith(".js"), "kernel.ts local import must use .js: " + edge.specifier);
        continue;
      }
      assert.ok(
        edge.specifier === "@nexus/contracts" ||
          edge.specifier === "@nexus/infrastructure" ||
          edge.specifier.startsWith("node:"),
        "kernel.ts:" + edge.line + " has disallowed dependency " + edge.specifier,
      );
    }
    assert.equal(
      kernelEdges.some((edge) => edge.specifier.startsWith("@nexus/cli")),
      false,
      "core must never import cli",
    );
  });

  it("keeps provider-runtime.ts and agent-runtime.ts import rules unchanged", async () => {
    const providerEdges = extractImports(await readSource("packages/core/src/provider-runtime.ts"));
    const providerExternal = [...new Set(providerEdges.filter((edge) => !edge.specifier.startsWith(".")).map((edge) => edge.specifier))];
    assert.deepEqual(
      providerExternal.filter((specifier) => !specifier.startsWith("node:")),
      ["@nexus/contracts"],
      "provider-runtime.ts may import only @nexus/contracts and node builtins",
    );
    assert.deepEqual(
      providerExternal.filter((specifier) => specifier.startsWith("node:")),
      ["node:perf_hooks"],
    );
    assert.equal(
      providerEdges.some((edge) => /provider-registry|agent-runtime|session-runtime|workspace|kernel/.test(edge.specifier)),
      false,
      "provider-runtime.ts must not import other core modules",
    );

    const agentEdges = extractImports(await readSource("packages/core/src/agent-runtime.ts"));
    assert.deepEqual(
      [...new Set(agentEdges.map((edge) => edge.specifier))],
      ["@nexus/contracts"],
      "agent-runtime.ts may import only @nexus/contracts",
    );
    const agentSource = await readSource("packages/core/src/agent-runtime.ts");
    for (const forbidden of ["ProviderRuntime", "ProviderRegistry", "ProviderFactory", "createAdapter", "disposeAll"]) {
      assert.equal(agentSource.includes(forbidden), false, "agent-runtime.ts must not reference " + forbidden);
    }
  });

  it("keeps contracts session.ts import-free and contract domain edges one-way", async () => {
    const sessionEdges = extractImports(await readSource("packages/contracts/src/session.ts"));
    assert.deepEqual(sessionEdges, [], "session.ts must have zero imports");

    const providerEdges = extractImports(await readSource("packages/contracts/src/provider.ts"));
    for (const edge of providerEdges) {
      assert.equal(
        /(?:^|\/)(agent|session)\.js$/.test(edge.specifier),
        false,
        "provider.ts must not import agent/session: " + edge.specifier,
      );
    }
    const agentEdges = extractImports(await readSource("packages/contracts/src/agent.ts"));
    for (const edge of agentEdges) {
      assert.ok(
        ["./logger.js", "./provider.js", "./version.js"].includes(edge.specifier),
        "agent.ts has unexpected import " + edge.specifier,
      );
      assert.equal(edge.typeOnly, true, "agent.ts must keep type-only imports: " + edge.specifier);
    }
    const errorsEdges = extractImports(await readSource("packages/contracts/src/errors.ts"));
    assert.deepEqual(errorsEdges, [], "errors.ts must have zero imports");
  });

  it("keeps the full packages/*/src import graph acyclic and direction contracts <- infrastructure <- core <- cli", async () => {
    const packagesDir = join(repoRoot, "packages");
    const allowedInternal: Record<string, readonly string[]> = {
      contracts: [],
      infrastructure: ["@nexus/contracts"],
      core: ["@nexus/contracts", "@nexus/infrastructure"],
      cli: ["@nexus/contracts", "@nexus/infrastructure", "@nexus/core"],
    };
    const pkgEntries = (await readdir(packagesDir, { withFileTypes: true })).filter((entry) => entry.isDirectory());
    const allFiles: string[] = [];
    for (const pkg of pkgEntries) {
      await collectTs(join(packagesDir, pkg.name, "src"), allFiles);
    }
    const fileSet = new Set(allFiles.map((file) => toPosix(file)));
    const graph = new Map<string, string[]>();

    for (const file of allFiles) {
      const pkgName = relative(packagesDir, file).split(sep)[0] ?? "";
      const allowed = allowedInternal[pkgName];
      assert.ok(allowed !== undefined, "unregistered package " + pkgName);
      const source = await readFile(file, "utf8");
      const targets: string[] = [];
      for (const edge of extractImports(source)) {
        const specifier = edge.specifier;
        if (specifier.startsWith(".")) {
          assert.ok(specifier.endsWith(".js"), pkgName + " relative import must end with .js: " + specifier);
          const resolved = resolve(dirname(file), specifier.replace(/\.js$/, ".ts"));
          const posixTarget = toPosix(resolved);
          assert.ok(
            posixTarget.startsWith(toPosix(join(packagesDir, pkgName)) + "/"),
            pkgName + " relative import escapes package: " + specifier,
          );
          assert.ok(fileSet.has(posixTarget), file + " import target does not exist: " + specifier);
          targets.push(posixTarget);
          continue;
        }
        if (specifier.startsWith("node:")) continue;
        assert.ok(specifier.startsWith("@nexus/"), "external runtime dependency is not allowed: " + specifier);
        assert.equal(specifier.slice("@nexus/".length).includes("/"), false, "deep package import is not allowed: " + specifier);
        assert.ok(allowed.includes(specifier), pkgName + " may not import " + specifier);
        targets.push(specifier);
      }
      graph.set(toPosix(file), targets);
    }

    const visiting = new Set<string>();
    const visited = new Set<string>();
    const visit = (file: string, trail: string[]): void => {
      if (visited.has(file)) return;
      if (visiting.has(file)) {
        assert.fail("import cycle detected: " + [...trail, file].join(" -> "));
      }
      visiting.add(file);
      for (const target of graph.get(file) ?? []) {
        if (target.startsWith("@nexus/")) continue;
        visit(target, [...trail, file]);
      }
      visiting.delete(file);
      visited.add(file);
    };
    for (const file of graph.keys()) visit(file, []);
    assert.equal(visited.size, graph.size);
  });
});

// ===========================================================================
// Error, event, documentation and CI consistency
// ===========================================================================

describe("Wave 02-C error, event and documentation consistency", () => {
  it("documents SessionError persistence-failed and keeps store categories inside the documented set", async () => {
    assert.equal(ErrorCodes.SESSION, "NEXUS_SESSION");
    const expectedCategories = [
      "invalid-transition",
      "invalid-session",
      "not-found",
      "deleted",
      "conflict",
      "invalid-checkpoint",
      "invalid-message",
      "invalid-options",
      "persistence-failed",
    ];
    const contractsDoc = await readSource("docs/architecture/contracts.md");
    const sessionRow = contractsDoc.split(/\r?\n/).find((line) => line.includes("| `SessionError` |"));
    assert.ok(sessionRow !== undefined, "contracts.md must document SessionError");
    for (const category of expectedCategories) {
      assert.ok(sessionRow.includes(category), "contracts.md SessionError row must document " + category);
    }

    const storeSource = await readSource("packages/infrastructure/src/session-store.ts");
    const literals = new Set([...storeSource.matchAll(/category:\s*"([a-z-]+)"/g)].map((match) => match[1] ?? ""));
    for (const category of literals) {
      assert.ok(expectedCategories.includes(category), "session-store.ts uses undocumented category " + category);
    }
    for (const category of expectedCategories) {
      assert.ok(literals.has(category), "session-store.ts must use category " + category);
    }
    assert.match(storeSource, /details:\s*\{\s*category:\s*"persistence-failed"\s*,\s*operation/);

    const adr018 = await readSource("docs/architecture/adr/ADR-018-sqlite-session-store.md");
    assert.ok(adr018.includes("persistence-failed"), "ADR-018 must document persistence-failed");
    const sessionDoc = await readSource("docs/wave-02c/session-persistence.md");
    assert.ok(sessionDoc.includes("persistence-failed"), "session-persistence.md must document persistence-failed");
  });

  it("keeps AgentErrorCategories aligned with docs and ProviderError categories unchanged", async () => {
    assert.deepEqual([...ProviderErrorCategories], [
      "invalid-request",
      "auth",
      "rate-limit",
      "timeout",
      "cancelled",
      "context-length",
      "unavailable",
      "provider-failed",
    ]);
    assert.equal(new Set(ProviderErrorCategories).size, ProviderErrorCategories.length);

    const contractsDoc = await readSource("docs/architecture/contracts.md");
    const agentRow = contractsDoc.split(/\r?\n/).find((line) => line.includes("| `AgentError` |"));
    assert.ok(agentRow !== undefined, "contracts.md must document AgentError");
    for (const category of AgentErrorCategories) {
      assert.ok(agentRow.includes(category), "contracts.md AgentError row must include " + category);
      assert.ok(contractsDoc.includes(category), "contracts.md must include AgentError category " + category);
    }
    assert.ok(contractsDoc.includes("AgentErrorCategories"), "contracts.md must document AgentErrorCategories");
    assert.ok(contractsDoc.includes("AgentErrorCategory"), "contracts.md must document AgentErrorCategory");

    const adr020 = await readSource("docs/architecture/adr/ADR-020-runtime-hardening.md");
    for (const category of AgentErrorCategories) {
      assert.ok(adr020.includes(category), "ADR-020 must include AgentError category " + category);
    }
    const runtimeDoc = await readSource("docs/wave-02c/runtime-hardening.md");
    for (const category of AgentErrorCategories) {
      assert.ok(runtimeDoc.includes(category), "runtime-hardening.md must include AgentError category " + category);
    }
  });

  it("keeps event names unique, namespaced and collision-free with no Wave 02-C event additions", () => {
    const agentValues = Object.values(AgentEventTypes);
    const sessionValues = Object.values(SessionEventTypes);
    const coreValues = Object.values(CoreEventTypes);
    assert.deepEqual([...agentValues].sort(), [
      "nexus.agent.run.cancelled",
      "nexus.agent.run.failed",
      "nexus.agent.run.started",
      "nexus.agent.run.succeeded",
    ]);
    assert.deepEqual([...sessionValues].sort(), [
      "nexus.session.archived",
      "nexus.session.checkpoint.saved",
      "nexus.session.created",
      "nexus.session.message.appended",
      "nexus.session.resumed",
    ]);
    assert.deepEqual([...coreValues].sort(), [
      "nexus.core.kernel.failed",
      "nexus.core.kernel.initialized",
      "nexus.core.kernel.initializing",
      "nexus.core.kernel.started",
      "nexus.core.kernel.starting",
      "nexus.core.kernel.stopped",
      "nexus.core.kernel.stopping",
      "nexus.core.module.failed",
      "nexus.core.module.initialized",
      "nexus.core.module.registered",
      "nexus.core.module.started",
      "nexus.core.module.stopped",
      "nexus.core.module.stopping",
      "nexus.core.provider.created",
      "nexus.core.provider.registered",
      "nexus.core.workspace.created",
      "nexus.core.workspace.opened",
    ]);
    const all: string[] = [...agentValues, ...sessionValues, ...coreValues];
    assert.equal(new Set(agentValues).size, agentValues.length);
    assert.equal(new Set(sessionValues).size, sessionValues.length);
    assert.equal(new Set(coreValues).size, coreValues.length);
    assert.equal(new Set(all).size, all.length, "event names must not collide");
    for (const value of agentValues) assert.match(value, /^nexus\.agent\./);
    for (const value of sessionValues) assert.match(value, /^nexus\.session\./);
    for (const value of coreValues) assert.match(value, /^nexus\.core\./);
    assert.equal(all.includes(PROVIDER_RUNTIME_SERVICE_KEY), false, "service key must not be an event name");
  });

  it("keeps the ADR index complete (ADR-001..ADR-020) and the Wave 02-C ADRs on disk", async () => {
    const adrIndex = await readSource("docs/architecture/adr/README.md");
    const rows = [...adrIndex.matchAll(/^\|\s*ADR-(\d{3})\s*\|(.+)$/gm)].map((match) => ({
      number: Number(match[1]),
      row: match[2] ?? "",
    }));
    const numbers = rows.map((entry) => entry.number);
    for (let index = 1; index <= 20; index += 1) {
      assert.ok(numbers.includes(index), "ADR index must contain ADR-" + String(index).padStart(3, "0"));
    }
    for (const entry of rows) {
      assert.ok(entry.row.includes("Accepted"), "ADR-" + String(entry.number).padStart(3, "0") + " must be Accepted");
    }

    const adrFiles = await readdir(join(repoRoot, "docs", "architecture", "adr"));
    for (let index = 1; index <= 20; index += 1) {
      const prefix = "ADR-" + String(index).padStart(3, "0") + "-";
      assert.ok(
        adrFiles.some((name) => name.startsWith(prefix) && name.endsWith(".md")),
        "missing ADR file for " + prefix,
      );
    }

    const adr018 = await readSource("docs/architecture/adr/ADR-018-sqlite-session-store.md");
    for (const term of ["0002_sessions", "SqliteSessionStore", "nexus_session_checkpoints", "persistence-failed", "nexus_session_messages"]) {
      assert.ok(adr018.includes(term), "ADR-018 must document " + term);
    }
    const adr019 = await readSource("docs/architecture/adr/ADR-019-kernel-provider-runtime-composition.md");
    for (const term of ["providerRuntime", "createKernelComposition", "getProviderRuntime", "nexus.core.providerRuntime", "disposeAll"]) {
      assert.ok(adr019.includes(term), "ADR-019 must document " + term);
    }
    const adr020 = await readSource("docs/architecture/adr/ADR-020-runtime-hardening.md");
    for (const term of ["D-B3", "D-B4", "D-B5", "D-B6", "AgentErrorCategories", "{ ...task.metadata, ...options.context?.metadata }"]) {
      assert.ok(adr020.includes(term), "ADR-020 must document " + term);
    }
  });

  it("keeps contracts.md sections 3, 6 and 9 and the infrastructure README aligned with Wave 02-C code", async () => {
    const contractsDoc = await readSource("docs/architecture/contracts.md");
    for (const term of [
      "SqliteSessionStore",
      "0002_sessions",
      "persistence-failed",
      "createKernelComposition",
      "getProviderRuntime",
      "nexus.core.providerRuntime",
      "after modules stop/dispose",
      "per-run adapter",
      "AgentErrorCategories",
      "{ ...task.metadata, ...options.context?.metadata }",
      "AgentRequest.options.metadata",
      "packages/infrastructure/test/session-store.test.ts",
      "packages/core/test/composition.test.ts",
      "packages/core/test/runtime-hardening.test.ts",
    ]) {
      assert.ok(contractsDoc.includes(term), "contracts.md must document " + term);
    }

    const infrastructureReadme = await readSource("docs/infrastructure/README.md");
    for (const term of ["0002_sessions", "sessionsMigration", "SqliteSessionStore", "persistence-failed", "infrastructureMigrations"]) {
      assert.ok(infrastructureReadme.includes(term), "docs/infrastructure/README.md must document " + term);
    }
  });

  it("keeps scripts/test.mjs and tsconfig.tests.json covering the Wave 02-C root suites", async () => {
    const runner = await readSource("scripts/test.mjs");
    assert.ok(runner.includes('collectTests(join(root, "tests"), files)'), "scripts/test.mjs must collect tests/");
    assert.ok(runner.includes('endsWith(".test.ts")'), "scripts/test.mjs must match *.test.ts");
    const testFiles = await readdir(join(repoRoot, "tests"));
    for (const expected of [
      "wave-02c-session-persistence.test.ts",
      "wave-02c-kernel-composition.test.ts",
      "wave-02c-runtime-hardening.test.ts",
      "wave-02c-boundaries.test.ts",
    ]) {
      assert.ok(testFiles.includes(expected), "tests/" + expected + " must exist");
    }

    const config = JSON.parse(await readSource("tsconfig.tests.json")) as { include?: string[] };
    assert.ok(Array.isArray(config.include), "tsconfig.tests.json must declare include");
    assert.ok(config.include.includes("tests/**/*.ts"), "tsconfig.tests.json must include tests/**/*.ts");
    assert.ok(
      config.include.includes("packages/*/test/**/*.ts"),
      "tsconfig.tests.json must include packages/*/test/**/*.ts",
    );

    const ci = await readSource(".github/workflows/ci.yml");
    assert.match(ci, /npm run verify/);
    const pkg = JSON.parse(await readSource("package.json")) as { scripts?: Record<string, string> };
    assert.equal(pkg.scripts?.test, "node scripts/test.mjs");
    const verify = pkg.scripts?.verify ?? "";
    for (const step of ["format:check", "lint", "build", "typecheck", "test"]) {
      assert.match(verify, new RegExp(step), "verify must include " + step);
    }
  });
});
