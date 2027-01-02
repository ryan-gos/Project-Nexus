import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import {
  AgentErrorCategories,
  AgentEventTypes,
  CONTRACT_VERSION,
  CoreEventTypes,
  ErrorCodes,
  ProviderErrorCategories,
  ProviderEventTypes,
  SessionEventTypes,
  type AgentAdapter,
  type AgentResponse,
  type EventOptions,
  type EventPublisher,
  type NexusEvent,
  type ProviderAdapter,
  type ProviderRequest,
} from "@nexus/contracts";
import * as contractsApi from "@nexus/contracts";
import * as coreApi from "@nexus/core";
import {
  AgentRegistry,
  AgentRuntime,
  AgentSessionBridge,
  InMemorySessionStore,
  ProviderRuntime,
  SESSION_STORE_MODULE_ID,
  SESSION_STORE_SERVICE_KEY,
  createKernelComposition,
  createSessionStoreModule,
  getSessionStore,
} from "@nexus/core";
import * as infrastructureApi from "@nexus/infrastructure";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

async function readSource(path: string): Promise<string> {
  return await readFile(join(repoRoot, path), "utf8");
}

function toPosix(value: string): string {
  return value.split(sep).join("/");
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
// Wave 02-C baseline public export snapshot (commit 2f9acf7), embedded as
// constants, read with: git show 2f9acf7:<path> (40 packages/*/src files).
// Do not depend on git at test runtime.
// ---------------------------------------------------------------------------

const WAVE_02C_BASELINE_EXPORTS: Record<string, readonly string[]> = {
  "packages/cli/src/index.ts": ["CliIo", "defaultCliIo", "USAGE", "runCli"],
  "packages/cli/src/main.ts": [],
  "packages/contracts/src/agent.ts": ["AgentDescriptor", "TokenUsage", "FinishReasons", "FinishReason", "AgentRequest", "AgentResponse", "AgentRunOptions", "AgentAdapter", "AgentContext", "AgentFactory", "AgentProviderPort", "AgentStates", "AgentState", "ToolPermissions", "ToolPermission", "AgentToolDecision", "AgentToolPolicy", "AgentToolSpec", "AgentTaskInput", "AgentTaskOutput", "AgentExecutionContext", "AgentRunHandle", "AgentEventTypes", "AgentEventType"],
  "packages/contracts/src/config.ts": ["ConfigIssue", "ConfigValidationResult", "ConfigValidator", "ConfigSnapshot", "ReadonlyConfig", "ConfigSectionDefinition"],
  "packages/contracts/src/contract.ts": ["ContractDescriptor", "defineContract", "ContractRegistry", "ContractName", "CompatibilityReason", "CompatibilityResult", "evaluateCompatibility", "assertContractCompatible", "CompatibilityStatus", "CompatibilityEntry", "CompatibilityMatrix", "defineCompatibilityMatrix", "findCompatibility", "isSupportedVersion", "DefaultCompatibilityMatrix", "DomainContractName", "DOMAIN_CONTRACT_NAMES", "DomainCompatibilityReason", "DomainCompatibilityResult", "DomainVersionRegistration", "DomainContractResolution", "DomainContractRegistry", "evaluateDomainCompatibility", "assertDomainContractCompatible"],
  "packages/contracts/src/errors.ts": ["ErrorCodes", "ErrorCode", "SerializedNexusError", "NexusErrorOptions", "NexusErrorDetailsOptions", "NexusError", "toNexusError", "ValidationError", "NotFoundError", "ConflictError", "LifecycleError", "ConfigError", "ModuleError", "ProviderError", "WorkspaceError", "DatabaseError", "MigrationError", "ContractError", "DependencyError", "AgentErrorCategories", "AgentErrorCategory", "AgentError", "SessionError"],
  "packages/contracts/src/events.ts": ["NexusEvent", "EventOptions", "EventHandler", "Unsubscribe", "EventPublisher", "EventSubscriber", "NexusEventBus", "NexusEventMap", "eventMatches", "CoreEventTypes", "CoreEventType", "KernelEventPayload", "ModuleEventPayload", "ProviderEventPayload", "WorkspaceEventPayload"],
  "packages/contracts/src/id.ts": ["createId"],
  "packages/contracts/src/index.ts": [],
  "packages/contracts/src/logger.ts": ["LogLevels", "LogLevel", "LogFields", "LogRecord", "Logger", "logLevelWeight", "shouldLog", "isLogLevel"],
  "packages/contracts/src/module.ts": ["ModuleStates", "ModuleState", "MODULE_ID_PATTERN", "ModuleDescriptor", "ModuleContext", "NexusModule"],
  "packages/contracts/src/observability.ts": ["DiagnosticSeverities", "DiagnosticSeverity", "DiagnosticEntryInput", "DiagnosticRecord", "DiagnosticSink", "MetricLabels", "MetricsRecorder"],
  "packages/contracts/src/provider.ts": ["CapabilityDescriptor", "CapabilityRegistry", "ProviderDeprecation", "ProviderDescriptor", "ProviderHealthStatuses", "ProviderHealthStatus", "ProviderHealth", "ProviderContext", "ProviderAdapter", "ProviderFactory", "ModelId", "ModelRef", "ModelCapabilityDescriptor", "ModelMetadata", "ProviderContentPart", "ProviderMessageRoles", "ProviderMessageRole", "ProviderMessage", "ToolDefinition", "ToolCall", "ToolCallResult", "ProviderTokenUsage", "ProviderRequest", "ProviderFinishReasons", "ProviderFinishReason", "ProviderResponse", "ProviderErrorCategories", "ProviderErrorCategory", "ProviderStreamEvent", "ProviderInvokeOptions"],
  "packages/contracts/src/services.ts": ["ServiceRegistry"],
  "packages/contracts/src/session.ts": ["SessionRoles", "SessionRole", "SessionStatuses", "SessionStatus", "SessionDescriptor", "SessionMessage", "CreateSessionInput", "AppendMessageInput", "SessionStore", "SessionCheckpoint", "ResumeOptions", "ResumeResult", "SessionEventTypes", "SessionEventType"],
  "packages/contracts/src/version.ts": ["NEXUS_VERSION", "CONTRACT_VERSION", "SemVer", "ParsedSemVer", "isSemVer", "parseSemVer", "compareSemVer", "isVersionCompatible"],
  "packages/core/src/agent-runtime.ts": ["AgentStateTransitions", "isAgentState", "assertAgentTransition", "AgentStateMachine", "AgentRunCreateOptions", "AgentRunController", "createAgentRun", "AGENT_ID_PATTERN", "AgentFactoryRegistrationOptions", "AgentRegistryDeps", "AgentRegistry", "evaluateToolPermission", "DefaultAgentToolPolicy", "assertToolAllowed", "AgentRuntimeOptions", "AgentRuntimeRunOptions", "AgentRuntime"],
  "packages/core/src/composition.ts": ["createKernelComposition", "getProviderRuntime"],
  "packages/core/src/config.ts": ["ConfigServiceOptions", "ConfigService"],
  "packages/core/src/core-config.ts": ["CoreConfig", "CORE_CONFIG_KEY", "CORE_CONFIG_VERSION", "coreConfigDefinition"],
  "packages/core/src/event-bus.ts": ["EventBusOptions", "EventBus"],
  "packages/core/src/index.ts": [],
  "packages/core/src/kernel.ts": ["KernelOptions", "ModuleHealth", "KernelHealth", "NexusKernel"],
  "packages/core/src/lifecycle.ts": ["KernelStates", "KernelState", "LifecycleListener", "LifecycleMachine", "canTransitionModule", "assertModuleTransition"],
  "packages/core/src/module-registry.ts": ["validateModuleDefinition", "ModuleRegistry"],
  "packages/core/src/provider-registry.ts": ["CapabilitySet", "ProviderRegistryDeps", "ProviderRegistry"],
  "packages/core/src/provider-runtime.ts": ["ProviderRequestValidationIssue", "validateProviderRequest", "invokeProvider", "collectProviderStream", "ProviderRuntimeRegistry", "ProviderRuntimeOptions", "PROVIDER_RUNTIME_MODULE_ID", "PROVIDER_RUNTIME_SERVICE_KEY", "ProviderRuntime", "createProviderRuntimeModule"],
  "packages/core/src/services.ts": ["ServiceContainer"],
  "packages/core/src/session-runtime.ts": ["SessionStateTransitions", "isSessionStatus", "assertSessionTransition", "SessionStateMachine", "InMemorySessionStoreOptions", "InMemorySessionStore"],
  "packages/core/src/workspace.ts": ["WORKSPACE_MANIFEST_FILE", "WORKSPACE_FILES_DIR", "WORKSPACE_SCHEMA_VERSION", "WorkspaceManifest", "CreateWorkspaceOptions", "parseWorkspaceManifest", "Workspace", "WorkspaceServiceDeps", "WorkspaceService"],
  "packages/infrastructure/src/config-store.ts": ["CONFIG_SCHEMA_VERSION", "ConfigStoreFile", "ConfigMigration", "ConfigStoreOptions", "ConfigStore", "parseEnvConfig"],
  "packages/infrastructure/src/database.ts": ["SqlParameter", "SqlParams", "QueryExecutionResult", "Database", "SqliteDatabaseOptions", "SqliteDatabase"],
  "packages/infrastructure/src/diagnostics.ts": ["DiagnosticCollectorOptions", "CaptureContext", "DiagnosticCollector"],
  "packages/infrastructure/src/index.ts": [],
  "packages/infrastructure/src/logger.ts": ["LogSink", "LoggerOptions", "StructuredLogger", "ConsoleSinkOptions", "createConsoleSink", "MemoryLogSink", "createMemorySink", "createLogger"],
  "packages/infrastructure/src/metrics.ts": ["CounterSnapshot", "GaugeSnapshot", "HistogramSnapshot", "MetricsSnapshot", "MetricsRegistry"],
  "packages/infrastructure/src/migrations.ts": ["MIGRATIONS_TABLE", "Migration", "AppliedMigration", "MigrationPlan", "MigrationStatus", "defineMigration", "checksumMigration", "Migrator"],
  "packages/infrastructure/src/migrations/0001-baseline.ts": ["baselineMigration", "infrastructureMigrations"],
  "packages/infrastructure/src/migrations/0002-sessions.ts": ["sessionsMigration"],
  "packages/infrastructure/src/session-store.ts": ["SqliteSessionStoreOptions", "SqliteSessionStore"],
};

// Additive named exports expected on top of 2f9acf7 for Wave 02-D (approved in the
// conductor contract docs commit 466b2d2): contracts only; no existing file gained
// exports elsewhere in packages/*/src.
const WAVE_02D_EXPECTED_ADDITIONS: Record<string, readonly string[]> = {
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

const WAVE_02D_NEW_FILES: Record<string, readonly string[]> = {
  "packages/core/src/session-composition.ts": [
    "SESSION_STORE_MODULE_ID",
    "SESSION_STORE_SERVICE_KEY",
    "SessionStoreModuleOptions",
    "CompositionOptions",
    "createSessionStoreModule",
    "registerSessionComposition",
    "getSessionStore",
  ],
  "packages/core/src/agent-session-bridge.ts": ["AgentSessionBridgeOptions", "BeginRunInput", "AgentSessionBridge"],
};

const CORE_INDEX_REEXPORTS = [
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
  "composition",
  "session-composition",
  "agent-runtime",
  "session-runtime",
  "agent-session-bridge",
  "agent-runner",
  "stream-framing",
  "observability-bridge",
 "cost-budget",
  "sse",
  "provider-conformance",
  "tool-registry",
] as const;

// Additive Wave 02-E modules approved on top of the baseline + Wave 02-D set.
const WAVE_02E_NEW_FILES: Record<string, readonly string[]> = {
  "packages/core/src/agent-runner.ts": [
    "AgentRunner",
    "AgentRunnerOptions",
    "AgentRunInput",
    "AgentRunnerRunOptions",
    "AgentRunResult",
    "AgentRunStatus",
  ],
  "packages/cli/src/providers/echo-provider.ts": ["echoProviderDescriptor", "createEchoProviderFactory"],
  // Additive Wave 03 modules.
  "packages/core/src/stream-framing.ts": [
    "StreamFrameKind",
    "StreamFrame",
    "StreamFramingOptions",
    "FrameBufferResult",
    "createFrameStream",
    "createFrameBuffer",
    "cancelFrames",
    "isTerminalFrame",
    "frameText",
  ],
  "packages/core/src/observability-bridge.ts": [
    "DEFAULT_OBSERVABILITY_PREFIXES",
    "DEFAULT_OBSERVABILITY_REDACT_KEYS",
    "OBSERVABILITY_PAYLOAD_SUMMARY_MAX_LENGTH",
    "ObservabilityBridgeOptions",
    "KernelObservabilityTarget",
    "KernelObservabilityBridgeOptions",
    "ObservabilityBridge",
    "createObservabilityBridge",
    "createKernelObservabilityBridge",
  ],
  "packages/cli/src/product.ts": [
    "ProductCliIo",
    "runProductRunCommand",
    "runSessionCreateCommand",
    "runSessionDeleteCommand",
  ],
  // Additive Wave 04 modules.
  "packages/core/src/sse.ts": [
    "encodeSseFrame",
    "decodeSseFrame",
    "encodeSseFrames",
    "parseSseFrames",
    "sseResponseHeaders",
    "cancelSseStream",
  ],
  "packages/core/src/provider-conformance.ts": [
    "ConformanceCheck",
    "ConformanceReport",
    "ProviderConformanceOptions",
    "ProviderConformanceCheckIds",
    "checkProviderAdapter",
  ],
  "packages/cli/src/providers/fixture-provider.ts": [
    "fixtureProviderDescriptor",
    "ProviderFixtureMatch",
    "ProviderFixtureResponse",
    "ProviderFixture",
    "createFixtureProviderFactory",
  ],
  "packages/infrastructure/src/migrations/0003-session-revisions.ts": ["sessionRevisionsMigration"],
  // Additive Wave 05 modules.
  "packages/core/src/tool-registry.ts": [
    "TOOL_SOURCE_ID_PATTERN",
    "ToolSourceTool",
    "ToolCatalog",
    "ToolSource",
    "ToolRegistryOptions",
    "ToolBinding",
    "ToolRegistry",
  ],
  "packages/cli/src/providers/vendor-provider.ts": ["VendorAuthType", "VendorProviderOptions", "createVendorProviderFactory", "vendorProviderDescriptor"],
  "packages/cli/src/session/session-agent-bridge.ts": ["AgentToolSpec", "AgentToolPolicy", "RunAgentInSessionInput", "RunAgentInSessionResult", "applyToolPolicy", "runAgentInSession"],
  "packages/core/src/cost-budget.ts": ["ModelPricing", "UsageRecord", "CostSummary", "BudgetLimit", "BudgetCheckResult", "normalizeTokens", "estimateCost", "summarizeUsage", "checkBudget", "UsageTracker"],
  "packages/cli/src/omniroute-skills.ts": [
    "OMNIROUTE_SOURCE_ID",
    "OMNIROUTE_AGENT_ID",
    "OmniRouteSkillOptions",
    "OmniRouteSkillAdapter",
    "OmniRouteSkillsAgentOptions",
    "createOmniRouteSkillsAgentFactory",
    "resolveOmniRouteSkillAllowlist",
    "runSkillsCommand",
  ],
};

const CONTRACTS_INDEX_REEXPORTS = [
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

const INFRASTRUCTURE_INDEX_REEXPORTS = [
  "logger",
  "config-store",
  "database",
  "migrations",
  "migrations/0001-baseline",
  "migrations/0002-sessions",
  "migrations/0003-session-revisions",
  "session-store",
  "diagnostics",
  "metrics",
] as const;

function reexportLines(source: string): string[] {
  return source
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("export * from"))
    .sort();
}

function expectedReexports(modules: readonly string[]): string[] {
  return modules.map((name) => 'export * from "./' + name + '.js";').sort();
}

// ===========================================================================
// Additive-only public API vs Wave 02-C baseline (commit 2f9acf7)
// ===========================================================================

describe("Wave 02-D additive-only public API vs Wave 02-C baseline (2f9acf7)", () => {
  it("removes or renames zero baseline exports across all 40 packages/*/src files", async () => {
    const removedAll: Record<string, string[]> = {};
    for (const [file, baseline] of Object.entries(WAVE_02C_BASELINE_EXPORTS)) {
      const current = collectExportNames(await readSource(file));
      const removed = baseline.filter((name) => !current.has(name));
      if (removed.length > 0) removedAll[file] = removed;
    }
    assert.deepEqual(removedAll, {}, "baseline exports were removed or renamed: " + JSON.stringify(removedAll));
    assert.equal(Object.keys(WAVE_02C_BASELINE_EXPORTS).length, 40, "baseline snapshot covers 40 files");
  });

  it("adds only the approved Wave 02-D contract exports on existing files", async () => {
    for (const [file, baseline] of Object.entries(WAVE_02C_BASELINE_EXPORTS)) {
      const current = collectExportNames(await readSource(file));
      const baselineSet = new Set(baseline);
      const additions = [...current].filter((name) => !baselineSet.has(name)).sort();
      const expected = [...(WAVE_02D_EXPECTED_ADDITIONS[file] ?? [])].sort();
      assert.deepEqual(additions, expected, file + " has unexpected additions vs the 2f9acf7 baseline");
    }
  });

  it("adds exactly the approved Wave 02-D and Wave 02-E modules with their expected exports", async () => {
    for (const [file, expected] of Object.entries({ ...WAVE_02D_NEW_FILES, ...WAVE_02E_NEW_FILES })) {
      const current = collectExportNames(await readSource(file));
      assert.deepEqual([...current].sort(), [...expected].sort(), file + " exports");
    }

    const currentFiles: string[] = [];
    for (const pkg of ["cli", "contracts", "core", "infrastructure"]) {
      await collectTs(join(repoRoot, "packages", pkg, "src"), currentFiles);
    }
    const relativeFiles = currentFiles.map((file) => toPosix(relative(repoRoot, file))).sort();
    const expectedFiles = [
      ...Object.keys(WAVE_02C_BASELINE_EXPORTS),
      ...Object.keys(WAVE_02D_NEW_FILES),
      ...Object.keys(WAVE_02E_NEW_FILES),
      // P04 Bridge v0.1 standalone MCP relay modules
      "packages/cli/src/bridge/config.ts",
      "packages/cli/src/bridge/main.ts",
      "packages/cli/src/bridge/mcp.ts",
      "packages/cli/src/bridge/opencode.ts",
      "packages/cli/src/bridge/server.ts",
      "packages/cli/src/bridge/tasks.ts",
      "packages/cli/src/providers/anthropic-messages-provider.ts",
    ].sort();
    assert.deepEqual(relativeFiles, expectedFiles, "packages/*/src file set vs baseline + Wave 02-D/02-E additions");
  });

  it("re-exports the new modules from @nexus/core and keeps the contracts/infrastructure index exports unchanged", async () => {
    assert.deepEqual(reexportLines(await readSource("packages/core/src/index.ts")), expectedReexports(CORE_INDEX_REEXPORTS));
    assert.deepEqual(
      reexportLines(await readSource("packages/contracts/src/index.ts")),
      expectedReexports(CONTRACTS_INDEX_REEXPORTS),
    );
    assert.deepEqual(
      reexportLines(await readSource("packages/infrastructure/src/index.ts")),
      expectedReexports(INFRASTRUCTURE_INDEX_REEXPORTS),
    );
    for (const name of ["session-composition", "agent-session-bridge"]) {
      assert.ok(
        (await readSource("packages/core/src/index.ts")).includes('export * from "./' + name + '.js";'),
        "core index must re-export " + name,
      );
    }
  });

  it("exposes every Wave 02-D public symbol at runtime through package roots", () => {
    assert.equal(typeof coreApi.createSessionStoreModule, "function");
    assert.equal(typeof coreApi.registerSessionComposition, "function");
    assert.equal(typeof coreApi.getSessionStore, "function");
    assert.equal(coreApi.SESSION_STORE_SERVICE_KEY, "nexus.core.sessions");
    assert.equal(coreApi.SESSION_STORE_MODULE_ID, "nexus.core.sessions");
    assert.equal(SESSION_STORE_SERVICE_KEY, "nexus.core.sessions");
    assert.equal(SESSION_STORE_MODULE_ID, "nexus.core.sessions");
    assert.equal(typeof coreApi.createKernelComposition, "function");
    assert.equal(typeof coreApi.AgentSessionBridge, "function");
    assert.equal(typeof coreApi.ProviderRuntime, "function");
    assert.equal(typeof coreApi.AgentRuntime, "function");
    assert.equal(typeof createSessionStoreModule, "function");
    assert.equal(typeof createKernelComposition, "function");
    assert.equal(typeof getSessionStore, "function");
    assert.equal(typeof AgentSessionBridge, "function");

    assert.equal(typeof infrastructureApi.SqliteDatabase, "function");
    assert.equal(typeof infrastructureApi.SqliteSessionStore, "function");
    assert.equal(coreApi.PROVIDER_RUNTIME_SERVICE_KEY, "nexus.core.providerRuntime");
    assert.equal(contractsApi.ErrorCodes.SESSION, "NEXUS_SESSION");
  });

  it("keeps every package free of external runtime dependencies and default exports", async () => {
    const expectedWorkspaceDependencies: Record<string, string[]> = {
      contracts: [],
      infrastructure: ["@nexus/contracts"],
      core: ["@nexus/contracts", "@nexus/infrastructure"],
      cli: ["@nexus/contracts", "@nexus/core", "@nexus/infrastructure"],
    };
    for (const [pkg, expected] of Object.entries(expectedWorkspaceDependencies)) {
      const manifest = JSON.parse(await readSource("packages/" + pkg + "/package.json")) as {
        dependencies?: Record<string, string>;
      };
      const deps = Object.keys(manifest.dependencies ?? {}).sort();
      assert.deepEqual(deps, [...expected].sort(), "packages/" + pkg + " may depend only on @nexus workspace packages in direction order");
      for (const dep of deps) {
        assert.ok(dep.startsWith("@nexus/"), "packages/" + pkg + " must not declare external runtime dependency " + dep);
      }
    }
    for (const file of [
      ...Object.keys(WAVE_02D_NEW_FILES),
      "packages/core/src/index.ts",
      "packages/contracts/src/index.ts",
      "packages/infrastructure/src/index.ts",
    ]) {
      const source = await readSource(file);
      assert.equal(/export\s+default\b/.test(source), false, file + " must not use default exports");
    }
  });
});

// ===========================================================================
// Dependency direction, cycles and import boundaries
// ===========================================================================

describe("Wave 02-D dependency direction and cycle guards", () => {
  it("keeps session-composition.ts on @nexus/contracts + @nexus/infrastructure + core-local kernel only", async () => {
    const edges = extractImports(await readSource("packages/core/src/session-composition.ts"));
    const external = [...new Set(edges.filter((edge) => !edge.specifier.startsWith(".")).map((edge) => edge.specifier))].sort();
    assert.deepEqual(external, ["@nexus/contracts", "@nexus/infrastructure"]);
    const local = [...new Set(edges.filter((edge) => edge.specifier.startsWith(".")).map((edge) => edge.specifier))].sort();
    assert.deepEqual(local, ["./kernel.js"], "session-composition.ts may only use the core-local kernel module");
    for (const edge of edges) {
      assert.equal(/@nexus\/cli|node:sqlite/.test(edge.specifier), false, "disallowed import " + edge.specifier);
    }
    const kernelEdge = edges.find((edge) => edge.specifier === "./kernel.js");
    assert.ok(kernelEdge !== undefined && kernelEdge.typeOnly, "the ./kernel.js import must stay type-only");
  });

  it("keeps agent-session-bridge.ts on @nexus/contracts only (no concrete store, no core module)", async () => {
    const edges = extractImports(await readSource("packages/core/src/agent-session-bridge.ts"));
    assert.deepEqual([...new Set(edges.map((edge) => edge.specifier))], ["@nexus/contracts"]);
    assert.ok(edges.every((edge) => edge.specifier === "@nexus/contracts"), "agent-session-bridge may import only @nexus/contracts");
    const source = await readSource("packages/core/src/agent-session-bridge.ts");
    // Strip comments so JSDoc mentions of the concrete stores do not count as references.
    const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    for (const forbidden of ["InMemorySessionStore", "SqliteSessionStore", "@nexus/infrastructure", "@nexus/core", "./kernel.js"]) {
      assert.equal(code.includes(forbidden), false, "agent-session-bridge.ts must not reference " + forbidden);
    }
  });

  it("keeps provider-runtime.ts and agent-runtime.ts imports unchanged", async () => {
    const providerEdges = extractImports(await readSource("packages/core/src/provider-runtime.ts"));
    const providerExternal = [...new Set(providerEdges.filter((edge) => !edge.specifier.startsWith(".")).map((edge) => edge.specifier))];
    assert.deepEqual(providerExternal.filter((specifier) => !specifier.startsWith("node:")), ["@nexus/contracts"]);
    assert.deepEqual(providerExternal.filter((specifier) => specifier.startsWith("node:")), ["node:perf_hooks"]);
    assert.equal(
      providerEdges.some((edge) => /provider-registry|agent-runtime|session-runtime|workspace|kernel/.test(edge.specifier)),
      false,
      "provider-runtime.ts must not import other core modules",
    );
    assert.equal(
      providerEdges.some((edge) => /session-composition|agent-session-bridge/.test(edge.specifier)),
      false,
      "provider-runtime.ts must not import the Wave 02-D modules",
    );

    const agentEdges = extractImports(await readSource("packages/core/src/agent-runtime.ts"));
    assert.deepEqual([...new Set(agentEdges.map((edge) => edge.specifier))], ["@nexus/contracts"]);
    assert.equal(
      agentEdges.some((edge) => /session-composition|agent-session-bridge|provider-runtime/.test(edge.specifier)),
      false,
      "agent-runtime.ts must not import the Wave 02-D modules or provider runtime",
    );
  });

  it("keeps contracts one-way: session.ts import-free, provider.ts without agent/session, agent.ts type-only", async () => {
    const sessionEdges = extractImports(await readSource("packages/contracts/src/session.ts"));
    assert.deepEqual(sessionEdges, [], "session.ts must stay import-free");

    const providerEdges = extractImports(await readSource("packages/contracts/src/provider.ts"));
    assert.deepEqual(
      [...new Set(providerEdges.map((edge) => edge.specifier))].sort(),
      ["./config.js", "./errors.js", "./events.js", "./logger.js", "./version.js"],
      "provider.ts imports must stay config/logger/events/version plus the Wave 02-D type-only errors import",
    );
    for (const edge of providerEdges) {
      assert.equal(edge.typeOnly, true, "provider.ts imports must stay type-only: " + edge.specifier);
      assert.equal(/(?:^|\/)(agent|session)\.js$/.test(edge.specifier), false, "provider.ts must not import agent/session");
    }
    const providerSource = await readSource("packages/contracts/src/provider.ts");
    assert.equal(/(?:from\s+|import\s*\()["']\.\/(?:agent|session)\.js["']/.test(providerSource), false);

    const agentEdges = extractImports(await readSource("packages/contracts/src/agent.ts"));
    for (const edge of agentEdges) {
      assert.ok(
        ["./logger.js", "./provider.js", "./version.js"].includes(edge.specifier),
        "agent.ts has unexpected import " + edge.specifier,
      );
      assert.equal(edge.typeOnly, true, "agent.ts must keep type-only imports: " + edge.specifier);
    }
    const errorsEdges = extractImports(await readSource("packages/contracts/src/errors.ts"));
    assert.deepEqual(errorsEdges, [], "errors.ts must stay import-free");
  });

  it("keeps the full packages/*/src import graph acyclic and directed contracts <- infrastructure <- core <- cli", async () => {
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
      if (visiting.has(file)) assert.fail("import cycle detected: " + [...trail, file].join(" -> "));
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
    assert.equal(graph.size, 63, "existing source baseline plus isolated Anthropic prototype and P04 Bridge v0.1 modules");
  });
});

// ===========================================================================
// Error / event consistency with contracts.md and docs/wave-02d
// ===========================================================================

interface RecordedEvent {
  type: string;
  payload: Record<string, unknown>;
  options: EventOptions;
}

class RecordingPublisher implements EventPublisher {
  readonly events: RecordedEvent[] = [];
  async emit<T = unknown>(type: string, payload: T, options: EventOptions = {}): Promise<NexusEvent<T>> {
    this.events.push({ type, payload: payload as Record<string, unknown>, options });
    const event: NexusEvent<T> = {
      id: "evt-" + String(this.events.length),
      type,
      source: "qa.boundaries",
      timestamp: new Date().toISOString(),
      contractVersion: CONTRACT_VERSION,
      payload,
    };
    if (options.correlationId !== undefined) event.correlationId = options.correlationId;
    return event;
  }
}

function sortedKeys(payload: Record<string, unknown>): string[] {
  return Object.keys(payload).sort();
}

describe("Wave 02-D error and event consistency", () => {
  it("uses the exact documented event names with no collisions with nexus.core.*", () => {
    assert.deepEqual(ProviderEventTypes, {
      RequestStarted: "nexus.provider.request.started",
      RequestCompleted: "nexus.provider.request.completed",
      RequestFailed: "nexus.provider.request.failed",
    });
    assert.deepEqual(AgentEventTypes, {
      RunStarted: "nexus.agent.run.started",
      RunSucceeded: "nexus.agent.run.succeeded",
      RunFailed: "nexus.agent.run.failed",
      RunCancelled: "nexus.agent.run.cancelled",
    });
    assert.deepEqual(SessionEventTypes, {
      Created: "nexus.session.created",
      Archived: "nexus.session.archived",
      MessageAppended: "nexus.session.message.appended",
      CheckpointSaved: "nexus.session.checkpoint.saved",
      Resumed: "nexus.session.resumed",
    });

    const providerValues = Object.values(ProviderEventTypes);
    const agentValues = Object.values(AgentEventTypes);
    const sessionValues = Object.values(SessionEventTypes);
    const coreValues = Object.values(CoreEventTypes);
    const all: string[] = [...providerValues, ...agentValues, ...sessionValues, ...coreValues];
    assert.equal(new Set(all).size, all.length, "event names must be unique across namespaces");
    for (const value of providerValues) assert.match(value, /^nexus\.provider\.request\.(?:started|completed|failed)$/);
    for (const value of agentValues) assert.match(value, /^nexus\.agent\.run\.(?:started|succeeded|failed|cancelled)$/);
    for (const value of sessionValues) assert.match(value, /^nexus\.session\.(?:created|archived|message\.appended|checkpoint\.saved|resumed)$/);
    for (const value of coreValues) assert.match(value, /^nexus\.core\./);
    for (const reserved of [SESSION_STORE_SERVICE_KEY, SESSION_STORE_MODULE_ID, "nexus.core.providerRuntime"]) {
      assert.equal(all.includes(reserved), false, "service key/module id must not collide with an event name: " + reserved);
    }
  });

  it("documents every Wave 02-D event name and payload type in contracts.md section 4", async () => {
    const contractsDoc = await readSource("docs/architecture/contracts.md");
    for (const row of [
      "`nexus.provider.request.started` / `.completed` / `.failed`",
      "`nexus.agent.run.started` / `.succeeded` / `.failed` / `.cancelled`",
      "`nexus.session.created` / `.archived` / `.message.appended` / `.checkpoint.saved` / `.resumed`",
    ]) {
      assert.ok(contractsDoc.includes(row), "contracts.md section 4 must document event row " + row);
    }
    for (const typeName of [
      "ProviderRequestStartedEventPayload",
      "ProviderRequestCompletedEventPayload",
      "ProviderRequestFailedEventPayload",
      "AgentRunStartedEventPayload",
      "AgentRunSucceededEventPayload",
      "AgentRunFailedEventPayload",
      "AgentRunCancelledEventPayload",
      "SessionCreatedEventPayload",
      "SessionArchivedEventPayload",
      "SessionMessageAppendedEventPayload",
      "SessionCheckpointSavedEventPayload",
      "SessionResumedEventPayload",
    ]) {
      assert.ok(contractsDoc.includes(typeName), "contracts.md must document payload type " + typeName);
    }
    for (const term of ["ADR-022", "ProviderRuntime", "AgentRuntime", "AgentSessionBridge"]) {
      assert.ok(contractsDoc.includes(term), "contracts.md section 4 must reference " + term);
    }
    const reservedLine = contractsDoc.split(/\r?\n/).find((line) => line.includes("Wave 01 reserves `nexus.core.*`"));
    assert.ok(reservedLine !== undefined, "contracts.md section 5 reserved service key paragraph must exist");
    assert.match(reservedLine as string, /sessions/, "reserved service keys must include sessions");
  });

  it("matches the documented provider request payload fields", async () => {
    const publisher = new RecordingPublisher();
    const adapter: ProviderAdapter = {
      descriptor: {
        id: "qa.one",
        name: "QA Provider",
        version: "1.0.0",
        contractVersion: "1.1.0",
        capabilities: [{ id: "chat.completion", version: "1.0.0" }],
      },
      async invoke() {
        return { content: "ok", finishReason: "stop" };
      },
    };
    const runtime = new ProviderRuntime({
      registry: { has: () => true, list: () => ["qa.one"], create: async () => adapter },
      events: publisher,
    });
    await runtime.createAdapter("qa.one");
    const request: ProviderRequest = { model: { providerId: "qa.one", modelId: "m-one" }, messages: [{ role: "user", content: "hi" }] };
    await runtime.invoke(request, { metadata: { correlationId: "corr-1", runId: "run-1" } });
    assert.deepEqual(publisher.events.map((event) => event.type), [
      ProviderEventTypes.RequestStarted,
      ProviderEventTypes.RequestCompleted,
    ]);
    assert.deepEqual(sortedKeys(publisher.events[0]?.payload ?? {}), [
      "correlationId",
      "method",
      "modelId",
      "providerId",
      "requestId",
      "runId",
      "startedAt",
    ]);
    assert.deepEqual(sortedKeys(publisher.events[1]?.payload ?? {}), [
      "correlationId",
      "durationMs",
      "method",
      "modelId",
      "outcome",
      "providerId",
      "requestId",
      "runId",
      "startedAt",
    ]);
    assert.equal(publisher.events[0]?.payload.method, "invoke");
    assert.equal(publisher.events[1]?.payload.outcome, "success");

    const failurePublisher = new RecordingPublisher();
    const failing = new ProviderRuntime({
      registry: {
        has: () => true,
        list: () => ["qa.one"],
        create: async () => ({
          ...adapter,
          async invoke() {
            throw new Error("boom");
          },
        }),
      },
      events: failurePublisher,
    });
    await failing.createAdapter("qa.one");
    await assert.rejects(failing.invoke(request));
    assert.deepEqual(sortedKeys(failurePublisher.events[1]?.payload ?? {}), [
      "category",
      "durationMs",
      "error",
      "method",
      "modelId",
      "outcome",
      "providerId",
      "requestId",
      "startedAt",
    ]);
    assert.equal(failurePublisher.events[1]?.payload.outcome, "error");
  });

  it("matches the documented agent run payload fields", async () => {
    const publisher = new RecordingPublisher();
    const registry = new AgentRegistry();
    const adapter: AgentAdapter = {
      descriptor: { id: "qa.agent", name: "QA Agent", version: "1.0.0", capabilities: [] },
      run: async (): Promise<AgentResponse> => ({ output: "done", finishReason: "stop" }),
    };
    registry.registerFactory({ agentId: "qa.agent", create: () => adapter });
    const runtime = new AgentRuntime({ registry, events: publisher });
    const handle = await runtime.run("qa.agent", { task: "hello" }, { sessionId: "session-1", context: { metadata: { correlationId: "corr-a" } } });
    await handle.result();
    assert.deepEqual(publisher.events.map((event) => event.type), [AgentEventTypes.RunStarted, AgentEventTypes.RunSucceeded]);
    assert.deepEqual(sortedKeys(publisher.events[0]?.payload ?? {}), [
      "agentId",
      "correlationId",
      "runId",
      "sessionId",
      "startedAt",
    ]);
    assert.deepEqual(sortedKeys(publisher.events[1]?.payload ?? {}), [
      "agentId",
      "correlationId",
      "durationMs",
      "finishReason",
      "outcome",
      "runId",
      "sessionId",
      "startedAt",
    ]);
    assert.equal(publisher.events[1]?.payload.outcome, "succeeded");
    assert.equal(publisher.events[1]?.payload.finishReason, "stop");

    const failPublisher = new RecordingPublisher();
    const failRegistry = new AgentRegistry();
    failRegistry.registerFactory({
      agentId: "qa.agent",
      create: () => ({
        descriptor: { id: "qa.agent", name: "QA Agent", version: "1.0.0", capabilities: [] },
        run: (): Promise<AgentResponse> => Promise.reject(new Error("adapter boom")),
      }),
    });
    const failRuntime = new AgentRuntime({ registry: failRegistry, events: failPublisher });
    const failHandle = await failRuntime.run("qa.agent", { task: "hello" });
    await assert.rejects(failHandle.result());
    assert.deepEqual(failPublisher.events.map((event) => event.type), [AgentEventTypes.RunStarted, AgentEventTypes.RunFailed]);
    assert.deepEqual(sortedKeys(failPublisher.events[0]?.payload ?? {}), ["agentId", "runId", "startedAt"]);
    assert.deepEqual(sortedKeys(failPublisher.events[1]?.payload ?? {}), [
      "agentId",
      "category",
      "durationMs",
      "message",
      "outcome",
      "runId",
      "startedAt",
    ]);

    const cancelPublisher = new RecordingPublisher();
    const cancelRuntime = new AgentRuntime({ registry, events: cancelPublisher });
    const cancelHandle = await cancelRuntime.run("qa.agent", { task: "hello" });
    cancelHandle.cancel("stop");
    await assert.rejects(cancelHandle.result());
    assert.deepEqual(cancelPublisher.events.map((event) => event.type), [AgentEventTypes.RunCancelled]);
    assert.deepEqual(sortedKeys(cancelPublisher.events[0]?.payload ?? {}), [
      "agentId",
      "category",
      "durationMs",
      "message",
      "outcome",
      "reason",
      "runId",
      "startedAt",
    ]);
    assert.equal(cancelPublisher.events[0]?.payload.outcome, "cancelled");
  });

  it("matches the documented session payload fields emitted by AgentSessionBridge", async () => {
    const store = new InMemorySessionStore({ now: () => "2026-12-26T00:00:00.000Z" });
    await store.create({ id: "s-1" });
    const publisher = new RecordingPublisher();
    const bridge = new AgentSessionBridge({ store, events: publisher, now: () => "2026-12-26T00:00:01.000Z" });

    await bridge.beginRun("s-1", { runId: "run-1", content: "hello" });
    assert.deepEqual(sortedKeys(publisher.events[0]?.payload ?? {}), [
      "content",
      "correlationId",
      "createdAt",
      "messageId",
      "role",
      "runId",
      "sequence",
      "sessionId",
    ]);
    assert.equal(publisher.events[0]?.type, SessionEventTypes.MessageAppended);

    const checkpoint = await bridge.checkpoint("s-1", { turn: 1 });
    assert.equal(publisher.events[1]?.type, SessionEventTypes.CheckpointSaved);
    assert.deepEqual(sortedKeys(publisher.events[1]?.payload ?? {}), ["checkpointId", "createdAt", "sequence", "sessionId"]);
    assert.equal(publisher.events[1]?.payload.checkpointId, checkpoint.id);

    await bridge.resume("s-1");
    assert.equal(publisher.events[2]?.type, SessionEventTypes.Resumed);
    assert.deepEqual(sortedKeys(publisher.events[2]?.payload ?? {}), ["checkpointId", "messageCount", "nextSequence", "sessionId"]);

    await bridge.archive("s-1");
    assert.equal(publisher.events[3]?.type, SessionEventTypes.Archived);
    assert.deepEqual(sortedKeys(publisher.events[3]?.payload ?? {}), ["sessionId", "status", "updatedAt"]);

    const types = publisher.events.map((event) => event.type);
    assert.equal(types.includes(SessionEventTypes.Created), false, "the bridge must not emit the reserved nexus.session.created");
    const eventsDoc = await readSource("docs/wave-02d/runtime-events.md");
    for (const term of [
      "nexus.provider.request.started",
      "nexus.provider.request.completed",
      "nexus.provider.request.failed",
      "nexus.agent.run.started",
      "nexus.agent.run.succeeded",
      "nexus.agent.run.failed",
      "nexus.agent.run.cancelled",
      "nexus.session.message.appended",
      "nexus.session.checkpoint.saved",
      "nexus.session.resumed",
      "nexus.session.archived",
    ]) {
      assert.ok(eventsDoc.includes(term), "docs/wave-02d/runtime-events.md must document " + term);
    }
  });

  it("keeps SessionError categories, ProviderError categories and AgentError categories unchanged", async () => {
    assert.equal(ErrorCodes.SESSION, "NEXUS_SESSION");
    const sessionCategories = [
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
    for (const category of sessionCategories) {
      assert.ok(sessionRow.includes(category), "contracts.md SessionError row must document " + category);
    }
    const storeSource = await readSource("packages/infrastructure/src/session-store.ts");
    const literals = new Set([...storeSource.matchAll(/category:\s*"([a-z-]+)"/g)].map((match) => match[1] ?? ""));
    assert.deepEqual([...literals].sort(), [...sessionCategories].sort(), "session-store.ts categories must equal the documented set");
    const bridgeSource = await readSource("packages/core/src/agent-session-bridge.ts");
    const bridgeLiterals = new Set([...bridgeSource.matchAll(/category:\s*"([a-z-]+)"/g)].map((match) => match[1] ?? ""));
    for (const category of bridgeLiterals) {
      assert.ok(sessionCategories.includes(category), "agent-session-bridge.ts uses undocumented category " + category);
    }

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
    assert.deepEqual([...AgentErrorCategories], [
      "invalid-transition",
      "cancelled",
      "timeout",
      "agent-failed",
      "tool-denied",
    ]);
  });
});

// ===========================================================================
// CI / typecheck / test collection guards
// ===========================================================================

describe("Wave 02-D CI, typecheck and test collection guards", () => {
  it("collects tests/**/*.test.ts via scripts/test.mjs and typechecks tests/**/*.ts", async () => {
    const runner = await readSource("scripts/test.mjs");
    assert.ok(runner.includes('collectTests(join(root, "tests"), files)'), "scripts/test.mjs must collect tests/");
    assert.ok(runner.includes('endsWith(".test.ts")'), "scripts/test.mjs must match *.test.ts");
    assert.ok(runner.includes('collectTests(join(packagesDir, entry.name, "test"), files)'), "scripts/test.mjs must collect packages/*/test");

    const config = JSON.parse(await readSource("tsconfig.tests.json")) as { include?: string[] };
    assert.ok(Array.isArray(config.include), "tsconfig.tests.json must declare include");
    assert.ok(config.include.includes("tests/**/*.ts"), "tsconfig.tests.json must include tests/**/*.ts");
    assert.ok(config.include.includes("packages/*/test/**/*.ts"), "tsconfig.tests.json must include packages/*/test/**/*.ts");

    const ci = await readSource(".github/workflows/ci.yml");
    assert.match(ci, /node-version:\s*"24"/);
    assert.match(ci, /npm run verify/);

    const pkg = JSON.parse(await readSource("package.json")) as { scripts?: Record<string, string> };
    assert.equal(pkg.scripts?.test, "node scripts/test.mjs");
    const verify = pkg.scripts?.verify ?? "";
    for (const step of ["format:check", "lint", "build", "typecheck", "test"]) {
      assert.match(verify, new RegExp(step), "verify must include " + step);
    }
  });

  it("ships the Wave 02-D root QA suites and contains no skipped, todo or only tests", async () => {
    const testFiles = await readdir(join(repoRoot, "tests"));
    const expected = [
      "wave-02d-session-wiring.test.ts",
      "wave-02d-runtime-events.test.ts",
      "wave-02d-concurrency.test.ts",
      "wave-02d-boundaries.test.ts",
      "wave-02d-docs-consistency.test.ts",
    ];
    for (const file of expected) {
      assert.ok(testFiles.includes(file), "tests/" + file + " must exist");
    }
    for (const file of expected) {
      const source = await readSource("tests/" + file);
      for (const forbidden of [/\.skip\s*\(/, /\.only\s*\(/, /\.todo\s*\(/, /skip:\s*true/, /only:\s*true/, /todo:\s*true/]) {
        assert.equal(forbidden.test(source), false, "tests/" + file + " must not skip/only/todo tests: " + String(forbidden));
      }
      assert.ok(/^\s*(?:it|describe)\(/m.test(source), "tests/" + file + " must contain tests");
    }
  });
});
