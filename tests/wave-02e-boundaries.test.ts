import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import * as coreApi from "@nexus/core";
import { ProviderRuntime } from "@nexus/core";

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

function reexportLines(source: string): string[] {
  return source
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("export * from"))
    .sort();
}

// Wave 02-D baseline public export snapshot at commit 7d8dacd (42 files: 40 Wave 02-C
// baseline files + session-composition.ts + agent-session-bridge.ts), embedded so tests
// never depend on git at runtime.
const WAVE_02D_BASELINE_EXPORTS: Record<string, readonly string[]> = {
  "packages/cli/src/index.ts": ["CliIo", "defaultCliIo", "USAGE", "runCli"],
  "packages/cli/src/main.ts": [],
  "packages/contracts/src/agent.ts": ["AgentDescriptor", "TokenUsage", "FinishReasons", "FinishReason", "AgentRequest", "AgentResponse", "AgentRunOptions", "AgentAdapter", "AgentContext", "AgentFactory", "AgentProviderPort", "AgentStates", "AgentState", "ToolPermissions", "ToolPermission", "AgentToolDecision", "AgentToolPolicy", "AgentToolSpec", "AgentTaskInput", "AgentTaskOutput", "AgentExecutionContext", "AgentRunHandle", "AgentEventTypes", "AgentEventType", "AgentRunEventBase", "AgentRunStartedEventPayload", "AgentRunSucceededEventPayload", "AgentRunFailedEventPayload", "AgentRunCancelledEventPayload", "AgentRunEventPayload"],
  "packages/contracts/src/config.ts": ["ConfigIssue", "ConfigValidationResult", "ConfigValidator", "ConfigSnapshot", "ReadonlyConfig", "ConfigSectionDefinition"],
  "packages/contracts/src/contract.ts": ["ContractDescriptor", "defineContract", "ContractRegistry", "ContractName", "CompatibilityReason", "CompatibilityResult", "evaluateCompatibility", "assertContractCompatible", "CompatibilityStatus", "CompatibilityEntry", "CompatibilityMatrix", "defineCompatibilityMatrix", "findCompatibility", "isSupportedVersion", "DefaultCompatibilityMatrix", "DomainContractName", "DOMAIN_CONTRACT_NAMES", "DomainCompatibilityReason", "DomainCompatibilityResult", "DomainVersionRegistration", "DomainContractResolution", "DomainContractRegistry", "evaluateDomainCompatibility", "assertDomainContractCompatible"],
  "packages/contracts/src/errors.ts": ["ErrorCodes", "ErrorCode", "SerializedNexusError", "NexusErrorOptions", "NexusErrorDetailsOptions", "NexusError", "toNexusError", "ValidationError", "NotFoundError", "ConflictError", "LifecycleError", "ConfigError", "ModuleError", "ProviderError", "WorkspaceError", "DatabaseError", "MigrationError", "ContractError", "DependencyError", "AgentErrorCategories", "AgentErrorCategory", "AgentError", "SessionError"],
  "packages/contracts/src/events.ts": ["NexusEvent", "EventOptions", "EventHandler", "Unsubscribe", "EventPublisher", "EventSubscriber", "NexusEventBus", "NexusEventMap", "eventMatches", "CoreEventTypes", "CoreEventType", "KernelEventPayload", "ModuleEventPayload", "ProviderEventPayload", "WorkspaceEventPayload"],
  "packages/contracts/src/id.ts": ["createId"],
  "packages/contracts/src/index.ts": [],
  "packages/contracts/src/logger.ts": ["LogLevels", "LogLevel", "LogFields", "LogRecord", "Logger", "logLevelWeight", "shouldLog", "isLogLevel"],
  "packages/contracts/src/module.ts": ["ModuleStates", "ModuleState", "MODULE_ID_PATTERN", "ModuleDescriptor", "ModuleContext", "NexusModule"],
  "packages/contracts/src/observability.ts": ["DiagnosticSeverities", "DiagnosticSeverity", "DiagnosticEntryInput", "DiagnosticRecord", "DiagnosticSink", "MetricLabels", "MetricsRecorder"],
  "packages/contracts/src/provider.ts": ["CapabilityDescriptor", "CapabilityRegistry", "ProviderDeprecation", "ProviderDescriptor", "ProviderHealthStatuses", "ProviderHealthStatus", "ProviderHealth", "ProviderContext", "ProviderAdapter", "ProviderFactory", "ModelId", "ModelRef", "ModelCapabilityDescriptor", "ModelMetadata", "ProviderContentPart", "ProviderMessageRoles", "ProviderMessageRole", "ProviderMessage", "ToolDefinition", "ToolCall", "ToolCallResult", "ProviderTokenUsage", "ProviderRequest", "ProviderFinishReasons", "ProviderFinishReason", "ProviderResponse", "ProviderErrorCategories", "ProviderErrorCategory", "ProviderStreamEvent", "ProviderInvokeOptions", "ProviderEventTypes", "ProviderEventType", "ProviderRequestMethod", "ProviderRequestOutcome", "ProviderRequestEventBase", "ProviderRequestStartedEventPayload", "ProviderRequestCompletedEventPayload", "ProviderRequestFailedEventPayload", "ProviderRequestEventPayload"],
  "packages/contracts/src/services.ts": ["ServiceRegistry"],
  "packages/contracts/src/session.ts": ["SessionRoles", "SessionRole", "SessionStatuses", "SessionStatus", "SessionDescriptor", "SessionMessage", "CreateSessionInput", "AppendMessageInput", "SessionStore", "SessionCheckpoint", "ResumeOptions", "ResumeResult", "SessionEventTypes", "SessionEventType", "SessionCreatedEventPayload", "SessionArchivedEventPayload", "SessionMessageAppendedEventPayload", "SessionCheckpointSavedEventPayload", "SessionResumedEventPayload", "SessionEventPayload"],
  "packages/contracts/src/version.ts": ["NEXUS_VERSION", "CONTRACT_VERSION", "SemVer", "ParsedSemVer", "isSemVer", "parseSemVer", "compareSemVer", "isVersionCompatible"],
  "packages/core/src/agent-runtime.ts": ["AgentStateTransitions", "isAgentState", "assertAgentTransition", "AgentStateMachine", "AgentRunCreateOptions", "AgentRunController", "createAgentRun", "AGENT_ID_PATTERN", "AgentFactoryRegistrationOptions", "AgentRegistryDeps", "AgentRegistry", "evaluateToolPermission", "DefaultAgentToolPolicy", "assertToolAllowed", "AgentRuntimeOptions", "AgentRuntimeRunOptions", "AgentRuntime"],
  "packages/core/src/agent-session-bridge.ts": ["AgentSessionBridgeOptions", "BeginRunInput", "AgentSessionBridge"],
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
  "packages/core/src/session-composition.ts": ["SESSION_STORE_MODULE_ID", "SESSION_STORE_SERVICE_KEY", "SessionStoreModuleOptions", "CompositionOptions", "createSessionStoreModule", "registerSessionComposition", "getSessionStore"],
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

const WAVE_02E_NEW_EXPORTS: Record<string, readonly string[]> = {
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

const WAVE_02E_ROOT_SUITES = [
  "wave-02e-provider-routing.test.ts",
  "wave-02e-echo-provider.test.ts",
  "wave-02e-cli-sessions.test.ts",
  "wave-02e-agent-runner.test.ts",
  "wave-02e-boundaries.test.ts",
  "wave-02e-docs-consistency.test.ts",
];

describe("Wave 02-E additive-only public API vs Wave 02-D baseline (7d8dacd)", () => {
  it("removes or renames zero baseline exports across all 42 files", async () => {
    const removedAll: Record<string, string[]> = {};
    for (const [file, baseline] of Object.entries(WAVE_02D_BASELINE_EXPORTS)) {
      const current = collectExportNames(await readSource(file));
      const removed = baseline.filter((name) => !current.has(name));
      if (removed.length > 0) removedAll[file] = removed;
    }
    assert.deepEqual(removedAll, {}, "baseline exports removed or renamed: " + JSON.stringify(removedAll));
    assert.equal(Object.keys(WAVE_02D_BASELINE_EXPORTS).length, 42);
  });

  it("adds no named exports to existing baseline files and only the approved new modules", async () => {
    for (const [file, baseline] of Object.entries(WAVE_02D_BASELINE_EXPORTS)) {
      const current = collectExportNames(await readSource(file));
      const baselineSet = new Set(baseline);
      const additions = [...current].filter((name) => !baselineSet.has(name)).sort();
      assert.deepEqual(additions, [], file + " unexpectedly gained named exports in Wave 02-E");
    }

    for (const [file, expected] of Object.entries(WAVE_02E_NEW_EXPORTS)) {
      const current = collectExportNames(await readSource(file));
      assert.deepEqual([...current].sort(), [...expected].sort(), file + " exports");
    }

    const files: string[] = [];
    for (const pkg of ["cli", "contracts", "core", "infrastructure"]) {
      await collectTs(join(repoRoot, "packages", pkg, "src"), files);
    }
    const relativeFiles = files.map((file) => toPosix(relative(repoRoot, file))).sort();
    const expectedFiles = [
      ...Object.keys(WAVE_02D_BASELINE_EXPORTS),
      ...Object.keys(WAVE_02E_NEW_EXPORTS),
      // P04 Bridge v0.1 standalone MCP relay modules
      "packages/cli/src/bridge/config.ts",
      "packages/cli/src/bridge/main.ts",
      "packages/cli/src/bridge/mcp.ts",
      "packages/cli/src/bridge/opencode.ts",
      "packages/cli/src/bridge/server.ts",
      "packages/cli/src/bridge/tasks.ts",
      "packages/cli/src/providers/anthropic-messages-provider.ts",
    ].sort();
    assert.deepEqual(relativeFiles, expectedFiles, "packages/*/src file set = 42 baseline + Wave 02-E + Wave 03 modules");
  });

  it("re-exports agent-runner from @nexus/core and keeps other index re-exports unchanged", async () => {
    const coreIndex = reexportLines(await readSource("packages/core/src/index.ts"));
    const expectedCore = [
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
    ]
      .map((name) => 'export * from "./' + name + '.js";')
      .sort();
    assert.deepEqual(coreIndex, expectedCore);

    const contractsIndex = reexportLines(await readSource("packages/contracts/src/index.ts"));
    assert.deepEqual(contractsIndex.length, 13, "contracts index re-export count unchanged");
    const infrastructureIndex = reexportLines(await readSource("packages/infrastructure/src/index.ts"));
    assert.deepEqual(infrastructureIndex.length, 10, "infrastructure index re-export count includes 0003-session-revisions");
    assert.equal(
      contractsIndex.includes('export * from "./agent-runner.js";'),
      false,
    );
  });

  it("exposes AgentRunner at runtime and keeps Wave 02-E routing/options changes as members", async () => {
    assert.equal(typeof coreApi.AgentRunner, "function");
    for (const method of [
      "attachEvents",
      "setDefaultProvider",
      "defaultProvider",
      "resolveRoute",
      "routes",
      "refreshAllModels",
      "refreshErrors",
    ] as const) {
      assert.equal(
        typeof (ProviderRuntime.prototype as unknown as Record<string, unknown>)[method],
        "function",
        "ProviderRuntime." + method,
      );
    }

    const providerSource = await readSource("packages/core/src/provider-runtime.ts");
    assert.ok(providerSource.includes("defaultProvider?: string"), "ProviderRuntimeOptions.defaultProvider member");
    for (const internal of ["ResolvedProviderRoute", "ProviderRoute", "ProviderRefreshError"]) {
      assert.equal(
        new RegExp("^export\\s+(?:interface|type|const|class)\\s+" + internal + "\\b", "m").test(providerSource),
        false,
        internal + " must stay a non-exported result shape",
      );
    }
    const sessionComposition = await readSource("packages/core/src/session-composition.ts");
    assert.match(sessionComposition, /providerEvents\?: boolean;/);
    assert.equal(
      collectExportNames(sessionComposition).has("wireProviderEvents"),
      false,
      "wireProviderEvents is internal",
    );
    assert.match(sessionComposition, /function wireProviderEvents\(/);
    const composition = await readSource("packages/core/src/composition.ts");
    assert.match(composition, /providerEvents/);
    const echoSource = await readSource("packages/cli/src/providers/echo-provider.ts");
    assert.equal(collectExportNames(echoSource).has("createEchoProviderFactory"), true);
    assert.equal(
      /export\s+default\b/.test(echoSource),
      false,
      "echo-provider must use named exports only",
    );
  });
});

describe("Wave 02-E dependency direction and cycle guards", () => {
  it("keeps echo-provider.ts importing only @nexus/contracts with no runtime I/O", async () => {
    const edges = extractImports(await readSource("packages/cli/src/providers/echo-provider.ts"));
    assert.deepEqual(
      [...new Set(edges.map((edge) => edge.specifier))],
      ["@nexus/contracts"],
      "echo-provider may import only @nexus/contracts",
    );
    const code = (await readSource("packages/cli/src/providers/echo-provider.ts"))
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/.*$/gm, "");
    for (const forbidden of ["@nexus/core", "@nexus/infrastructure", "node:fs", "node:http", "fetch("]) {
      assert.equal(code.includes(forbidden), false, "echo-provider must not use " + forbidden);
    }
  });

  it("keeps agent-runner.ts on @nexus/contracts plus local core runtime/bridge modules", async () => {
    const edges = extractImports(await readSource("packages/core/src/agent-runner.ts"));
    const external = [...new Set(edges.filter((edge) => !edge.specifier.startsWith(".")).map((edge) => edge.specifier))];
    assert.deepEqual(external.filter((specifier) => !specifier.startsWith("node:")), ["@nexus/contracts"]);
    assert.deepEqual(external.filter((specifier) => specifier.startsWith("node:")), []);
    const local = [...new Set(edges.filter((edge) => edge.specifier.startsWith(".")).map((edge) => edge.specifier))].sort();
    assert.deepEqual(local, ["./agent-runtime.js", "./agent-session-bridge.js"]);
    for (const edge of edges) {
      if (!edge.specifier.startsWith(".")) continue;
      assert.ok(edge.specifier.endsWith(".js"), "relative import must end with .js: " + edge.specifier);
      assert.equal(edge.specifier.includes(".."), false, "relative import must stay in the package");
    }
    assert.equal(
      edges.some((edge) => /provider-runtime|session-composition|kernel/.test(edge.specifier)),
      false,
      "agent-runner must not import provider-runtime, session-composition or kernel",
    );
  });

  it("keeps the CLI index on core/infrastructure/contracts package roots only", async () => {
    const edges = extractImports(await readSource("packages/cli/src/index.ts"));
    const external = edges.filter((edge) => !edge.specifier.startsWith(".")).map((edge) => edge.specifier);
    assert.deepEqual(
      [...new Set(external.filter((specifier) => specifier.startsWith("@nexus/")))].sort(),
      ["@nexus/contracts", "@nexus/core", "@nexus/infrastructure"],
    );
    assert.deepEqual(
      [...new Set(external.filter((specifier) => specifier.startsWith("node:")))].sort(),
      ["node:fs/promises", "node:path"],
    );
    for (const specifier of external) {
      assert.ok(specifier.startsWith("@nexus/") || specifier.startsWith("node:"), "unexpected import " + specifier);
      assert.equal(/@nexus\/[^/]+\//.test(specifier), false, "deep package import is not allowed: " + specifier);
      assert.equal(specifier.includes("node:sqlite"), false, "CLI must not import node:sqlite directly: " + specifier);
    }
  });

  it("keeps the full packages/*/src import graph acyclic (47 files) and one-way", async () => {
    const allowed: Record<string, readonly string[]> = {
      contracts: [],
      infrastructure: ["@nexus/contracts"],
      core: ["@nexus/contracts", "@nexus/infrastructure"],
      cli: ["@nexus/contracts", "@nexus/infrastructure", "@nexus/core"],
    };
    const files: string[] = [];
    for (const pkg of Object.keys(allowed)) {
      await collectTs(join(repoRoot, "packages", pkg, "src"), files);
    }
    const posixFiles = files.map((file) => toPosix(relative(repoRoot, file))).sort();
    assert.equal(posixFiles.length, 63, "existing source baseline plus isolated Anthropic prototype and P04 Bridge v0.1 modules");
    const fileSet = new Set(posixFiles);
    const graph = new Map<string, string[]>();

    for (const file of posixFiles) {
      const pkgName = file.split("/")[1] ?? "";
      const pkgDir = join(repoRoot, "packages", pkgName);
      const pkgAllowed = allowed[pkgName];
      assert.ok(pkgAllowed !== undefined, "unknown package " + pkgName);
      const targets: string[] = [];
      const edges = extractImports(await readSource(file));
      for (const edge of edges) {
        const specifier = edge.specifier;
        if (specifier.startsWith(".")) {
          assert.ok(specifier.endsWith(".js"), pkgName + " relative import must end with .js: " + specifier);
          const resolved = resolve(dirname(join(repoRoot, file)), specifier.replace(/\.js$/, ".ts"));
          const targetPosix = toPosix(relative(repoRoot, resolved));
          assert.ok(
            targetPosix.startsWith(toPosix(relative(repoRoot, pkgDir)) + "/"),
            pkgName + " relative import escapes package: " + specifier,
          );
          assert.ok(fileSet.has(targetPosix), file + " import target does not exist: " + specifier);
          targets.push(targetPosix);
          continue;
        }
        if (specifier.startsWith("node:")) continue;
        assert.ok(specifier.startsWith("@nexus/"), "external runtime dependency not allowed: " + specifier);
        const targetPkg = specifier.slice("@nexus/".length);
        assert.equal(targetPkg.includes("/"), false, "deep package import not allowed: " + specifier);
        assert.ok(
          pkgAllowed.includes(specifier),
          pkgName + " may not import " + specifier + " (allowed: " + pkgAllowed.join(", ") + ")",
        );
        targets.push(specifier);
      }
      graph.set(file, targets);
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
    for (const file of [...graph.keys()].sort()) visit(file, []);
    assert.equal(visited.size, graph.size);
  });
});

describe("Wave 02-E CI, typecheck and test collection guards", () => {
  it("collects tests/**/*.test.ts and typechecks tests/**/*.ts under npm run verify", async () => {
    const runner = await readSource("scripts/test.mjs");
    assert.ok(runner.includes('collectTests(join(root, "tests"), files)'));
    assert.ok(runner.includes('collectTests(join(packagesDir, entry.name, "test"), files)'));
    assert.ok(runner.includes('endsWith(".test.ts")'));

    const config = JSON.parse(await readSource("tsconfig.tests.json")) as { include?: string[] };
    assert.ok(Array.isArray(config.include));
    assert.ok(config.include.includes("tests/**/*.ts"));
    assert.ok(config.include.includes("packages/*/test/**/*.ts"));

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

  it("ships the six Wave 02-E root QA suites with no skipped, only or todo tests", async () => {
    const testFiles = await readdir(join(repoRoot, "tests"));
    for (const file of WAVE_02E_ROOT_SUITES) {
      assert.ok(testFiles.includes(file), "tests/" + file + " must exist");
      const source = await readSource("tests/" + file);
      for (const forbidden of [/\.skip\s*\(/, /\.only\s*\(/, /\.todo\s*\(/, /skip:\s*true/, /only:\s*true/, /todo:\s*true/]) {
        assert.equal(forbidden.test(source), false, "tests/" + file + " must not skip/only/todo: " + String(forbidden));
      }
      assert.ok(/^\s*(?:it|describe)\(/m.test(source), "tests/" + file + " must contain tests");
    }
  });
});
