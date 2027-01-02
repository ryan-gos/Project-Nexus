import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import * as coreApi from "@nexus/core";
import * as infrastructureApi from "@nexus/infrastructure";
import * as fixtureApi from "../packages/cli/dist/providers/fixture-provider.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

async function readSource(path: string): Promise<string> {
  return await readFile(join(repoRoot, path), "utf8");
}

async function exists(relativePath: string): Promise<boolean> {
  try {
    await readFile(join(repoRoot, relativePath), "utf8");
    return true;
  } catch {
    return false;
  }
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

// Public named-export snapshot at the Wave 03 baseline commit ddb17e7 (47 files),
// embedded so this suite never depends on git history at runtime.
const WAVE_02E_BASELINE_EXPORTS: Record<string, readonly string[]> = {"packages/cli/src/index.ts":["CliIo","defaultCliIo","USAGE","runCli"],"packages/cli/src/main.ts":[],"packages/cli/src/providers/echo-provider.ts":["echoProviderDescriptor","createEchoProviderFactory"],"packages/contracts/src/agent.ts":["AgentDescriptor","TokenUsage","FinishReasons","FinishReason","AgentRequest","AgentResponse","AgentRunOptions","AgentAdapter","AgentContext","AgentFactory","AgentProviderPort","AgentStates","AgentState","ToolPermissions","ToolPermission","AgentToolDecision","AgentToolPolicy","AgentToolSpec","AgentTaskInput","AgentTaskOutput","AgentExecutionContext","AgentRunHandle","AgentEventTypes","AgentEventType","AgentRunEventBase","AgentRunStartedEventPayload","AgentRunSucceededEventPayload","AgentRunFailedEventPayload","AgentRunCancelledEventPayload","AgentRunEventPayload"],"packages/contracts/src/config.ts":["ConfigIssue","ConfigValidationResult","ConfigValidator","ConfigSnapshot","ReadonlyConfig","ConfigSectionDefinition"],"packages/contracts/src/contract.ts":["ContractDescriptor","defineContract","ContractRegistry","ContractName","CompatibilityReason","CompatibilityResult","evaluateCompatibility","assertContractCompatible","CompatibilityStatus","CompatibilityEntry","CompatibilityMatrix","defineCompatibilityMatrix","findCompatibility","isSupportedVersion","DefaultCompatibilityMatrix","DomainContractName","DOMAIN_CONTRACT_NAMES","DomainCompatibilityReason","DomainCompatibilityResult","DomainVersionRegistration","DomainContractResolution","DomainContractRegistry","evaluateDomainCompatibility","assertDomainContractCompatible"],"packages/contracts/src/errors.ts":["ErrorCodes","ErrorCode","SerializedNexusError","NexusErrorOptions","NexusErrorDetailsOptions","NexusError","toNexusError","ValidationError","NotFoundError","ConflictError","LifecycleError","ConfigError","ModuleError","ProviderError","WorkspaceError","DatabaseError","MigrationError","ContractError","DependencyError","AgentErrorCategories","AgentErrorCategory","AgentError","SessionError"],"packages/contracts/src/events.ts":["NexusEvent","EventOptions","EventHandler","Unsubscribe","EventPublisher","EventSubscriber","NexusEventBus","NexusEventMap","eventMatches","CoreEventTypes","CoreEventType","KernelEventPayload","ModuleEventPayload","ProviderEventPayload","WorkspaceEventPayload"],"packages/contracts/src/id.ts":["createId"],"packages/contracts/src/index.ts":[],"packages/contracts/src/logger.ts":["LogLevels","LogLevel","LogFields","LogRecord","Logger","logLevelWeight","shouldLog","isLogLevel"],"packages/contracts/src/module.ts":["ModuleStates","ModuleState","MODULE_ID_PATTERN","ModuleDescriptor","ModuleContext","NexusModule"],"packages/contracts/src/observability.ts":["DiagnosticSeverities","DiagnosticSeverity","DiagnosticEntryInput","DiagnosticRecord","DiagnosticSink","MetricLabels","MetricsRecorder"],"packages/contracts/src/provider.ts":["CapabilityDescriptor","CapabilityRegistry","ProviderDeprecation","ProviderDescriptor","ProviderHealthStatuses","ProviderHealthStatus","ProviderHealth","ProviderContext","ProviderAdapter","ProviderFactory","ModelId","ModelRef","ModelCapabilityDescriptor","ModelMetadata","ProviderContentPart","ProviderMessageRoles","ProviderMessageRole","ProviderMessage","ToolDefinition","ToolCall","ToolCallResult","ProviderTokenUsage","ProviderRequest","ProviderFinishReasons","ProviderFinishReason","ProviderResponse","ProviderErrorCategories","ProviderErrorCategory","ProviderStreamEvent","ProviderInvokeOptions","ProviderEventTypes","ProviderEventType","ProviderRequestMethod","ProviderRequestOutcome","ProviderRequestEventBase","ProviderRequestStartedEventPayload","ProviderRequestCompletedEventPayload","ProviderRequestFailedEventPayload","ProviderRequestEventPayload"],"packages/contracts/src/services.ts":["ServiceRegistry"],"packages/contracts/src/session.ts":["SessionRoles","SessionRole","SessionStatuses","SessionStatus","SessionDescriptor","SessionMessage","CreateSessionInput","AppendMessageInput","SessionStore","SessionCheckpoint","ResumeOptions","ResumeResult","SessionEventTypes","SessionEventType","SessionCreatedEventPayload","SessionArchivedEventPayload","SessionMessageAppendedEventPayload","SessionCheckpointSavedEventPayload","SessionResumedEventPayload","SessionEventPayload"],"packages/contracts/src/version.ts":["NEXUS_VERSION","CONTRACT_VERSION","SemVer","ParsedSemVer","isSemVer","parseSemVer","compareSemVer","isVersionCompatible"],"packages/core/src/agent-runner.ts":["AgentRunStatus","AgentRunInput","AgentRunnerRunOptions","AgentRunResult","AgentRunnerOptions","AgentRunner"],"packages/core/src/agent-runtime.ts":["AgentStateTransitions","isAgentState","assertAgentTransition","AgentStateMachine","AgentRunCreateOptions","AgentRunController","createAgentRun","AGENT_ID_PATTERN","AgentFactoryRegistrationOptions","AgentRegistryDeps","AgentRegistry","evaluateToolPermission","DefaultAgentToolPolicy","assertToolAllowed","AgentRuntimeOptions","AgentRuntimeRunOptions","AgentRuntime"],"packages/core/src/agent-session-bridge.ts":["AgentSessionBridgeOptions","BeginRunInput","AgentSessionBridge"],"packages/core/src/composition.ts":["createKernelComposition","getProviderRuntime"],"packages/core/src/config.ts":["ConfigServiceOptions","ConfigService"],"packages/core/src/core-config.ts":["CoreConfig","CORE_CONFIG_KEY","CORE_CONFIG_VERSION","coreConfigDefinition"],"packages/core/src/event-bus.ts":["EventBusOptions","EventBus"],"packages/core/src/index.ts":[],"packages/core/src/kernel.ts":["KernelOptions","ModuleHealth","KernelHealth","NexusKernel"],"packages/core/src/lifecycle.ts":["KernelStates","KernelState","LifecycleListener","LifecycleMachine","canTransitionModule","assertModuleTransition"],"packages/core/src/module-registry.ts":["validateModuleDefinition","ModuleRegistry"],"packages/core/src/provider-registry.ts":["CapabilitySet","ProviderRegistryDeps","ProviderRegistry"],"packages/core/src/provider-runtime.ts":["ProviderRequestValidationIssue","validateProviderRequest","invokeProvider","collectProviderStream","ProviderRuntimeRegistry","ProviderRuntimeOptions","PROVIDER_RUNTIME_MODULE_ID","PROVIDER_RUNTIME_SERVICE_KEY","ProviderRuntime","createProviderRuntimeModule"],"packages/core/src/services.ts":["ServiceContainer"],"packages/core/src/session-composition.ts":["SESSION_STORE_MODULE_ID","SESSION_STORE_SERVICE_KEY","SessionStoreModuleOptions","CompositionOptions","createSessionStoreModule","registerSessionComposition","getSessionStore"],"packages/core/src/session-runtime.ts":["SessionStateTransitions","isSessionStatus","assertSessionTransition","SessionStateMachine","InMemorySessionStoreOptions","InMemorySessionStore"],"packages/core/src/workspace.ts":["WORKSPACE_MANIFEST_FILE","WORKSPACE_FILES_DIR","WORKSPACE_SCHEMA_VERSION","WorkspaceManifest","CreateWorkspaceOptions","parseWorkspaceManifest","Workspace","WorkspaceServiceDeps","WorkspaceService"],"packages/infrastructure/src/config-store.ts":["CONFIG_SCHEMA_VERSION","ConfigStoreFile","ConfigMigration","ConfigStoreOptions","ConfigStore","parseEnvConfig"],"packages/infrastructure/src/database.ts":["SqlParameter","SqlParams","QueryExecutionResult","Database","SqliteDatabaseOptions","SqliteDatabase"],"packages/infrastructure/src/diagnostics.ts":["DiagnosticCollectorOptions","CaptureContext","DiagnosticCollector"],"packages/infrastructure/src/index.ts":[],"packages/infrastructure/src/logger.ts":["LogSink","LoggerOptions","StructuredLogger","ConsoleSinkOptions","createConsoleSink","MemoryLogSink","createMemorySink","createLogger"],"packages/infrastructure/src/metrics.ts":["CounterSnapshot","GaugeSnapshot","HistogramSnapshot","MetricsSnapshot","MetricsRegistry"],"packages/infrastructure/src/migrations.ts":["MIGRATIONS_TABLE","Migration","AppliedMigration","MigrationPlan","MigrationStatus","defineMigration","checksumMigration","Migrator"],"packages/infrastructure/src/migrations/0001-baseline.ts":["baselineMigration","infrastructureMigrations"],"packages/infrastructure/src/migrations/0002-sessions.ts":["sessionsMigration"],"packages/infrastructure/src/session-store.ts":["SqliteSessionStoreOptions","SqliteSessionStore"]};
const WAVE_03_NEW_EXPORTS: Record<string, readonly string[]> = {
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
};;
const WAVE_03_BASELINE_EXPORTS: Record<string, readonly string[]> = {
  ...WAVE_02E_BASELINE_EXPORTS,
  ...WAVE_03_NEW_EXPORTS,
};

const WAVE_04_NEW_EXPORTS: Record<string, readonly string[]> = {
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

const WAVE_04_ROOT_SUITES = [
  "wave-04-sse.test.ts",
  "wave-04-conformance.test.ts",
  "wave-04-fixtures.test.ts",
  "wave-04-revision.test.ts",
  "wave-04-boundaries.test.ts",
];

async function allSourceFiles(): Promise<string[]> {
  const files: string[] = [];
  for (const pkg of ["cli", "contracts", "core", "infrastructure"]) {
    await collectTs(join(repoRoot, "packages", pkg, "src"), files);
  }
  return files.map((file) => toPosix(relative(repoRoot, file))).sort();
}

describe("Wave 04 additive API vs Wave 03 baseline (ddb17e7)", () => {
  it("embeds the 47-file baseline and removes or renames zero baseline exports", async () => {
    assert.equal(Object.keys(WAVE_03_BASELINE_EXPORTS).length, 47, "Wave 03 baseline has 44 + 3 source files");
    for (const wave04File of Object.keys(WAVE_04_NEW_EXPORTS)) {
      assert.equal(wave04File in WAVE_03_BASELINE_EXPORTS, false, "Wave 04 module must not sit in the baseline");
    }
    for (const [file, baseline] of Object.entries(WAVE_03_BASELINE_EXPORTS)) {
      const current = collectExportNames(await readSource(file));
      const baselineSet = new Set(baseline);
      const removed = baseline.filter((name) => !current.has(name));
      const added = [...current].filter((name) => !baselineSet.has(name)).sort();
      assert.deepEqual(removed, [], file + " removed or renamed baseline exports: " + JSON.stringify(removed));
      assert.deepEqual(added, [], file + " unexpectedly gained named exports: " + JSON.stringify(added));
    }
  });

  it("checks the four Wave 04 modules against the current source baseline", async () => {
    assert.equal(WAVE_04_NEW_EXPORTS["packages/core/src/sse.ts"]?.length, 6, "sse exports 6 symbols");
    assert.equal(
      WAVE_04_NEW_EXPORTS["packages/core/src/provider-conformance.ts"]?.length,
      5,
      "provider-conformance exports 5 symbols",
    );
    assert.equal(
      WAVE_04_NEW_EXPORTS["packages/cli/src/providers/fixture-provider.ts"]?.length,
      5,
      "fixture-provider exports 5 symbols",
    );
    assert.equal(
      WAVE_04_NEW_EXPORTS["packages/infrastructure/src/migrations/0003-session-revisions.ts"]?.length,
      1,
      "0003 exports 1 symbol",
    );
    for (const [file, expected] of Object.entries(WAVE_04_NEW_EXPORTS)) {
      const current = collectExportNames(await readSource(file));
      assert.deepEqual([...current].sort(), [...expected].sort(), file + " exports");
    }

    const sourceFiles = await allSourceFiles();
    const expectedFiles = [...Object.keys(WAVE_03_BASELINE_EXPORTS), ...Object.keys(WAVE_04_NEW_EXPORTS), "packages/cli/src/providers/anthropic-messages-provider.ts", ...["packages/cli/src/bridge/config.ts", "packages/cli/src/bridge/main.ts", "packages/cli/src/bridge/mcp.ts", "packages/cli/src/bridge/opencode.ts", "packages/cli/src/bridge/server.ts", "packages/cli/src/bridge/tasks.ts"]].sort();
    assert.equal(sourceFiles.length, 63, "existing source baseline plus isolated Anthropic prototype and P04 Bridge v0.1 modules");
    assert.deepEqual(sourceFiles, expectedFiles, "packages/*/src file set = Wave 03 baseline + Wave 04 modules");
    const packageNames = (await readdir(join(repoRoot, "packages"), { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    assert.deepEqual(packageNames, ["cli", "contracts", "core", "infrastructure"], "no new packages in Wave 04");
  });

  it("adds core +2 re-exports and infrastructure +1 re-export, leaving contracts and cli indexes unchanged", async () => {
    const baselineCore = [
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
    ]
      .map((name) => 'export * from "./' + name + '.js";')
      .sort();
    assert.equal(baselineCore.length, 18, "Wave 03 baseline core index has 18 re-export lines");
    const coreIndex = reexportLines(await readSource("packages/core/src/index.ts"));
    assert.equal(coreIndex.length, 22);
    for (const line of baselineCore) {
      assert.ok(coreIndex.includes(line), "missing baseline core re-export: " + line);
    }
    assert.deepEqual(
      coreIndex.filter((line) => !baselineCore.includes(line)).sort(),
      ['export * from "./cost-budget.js";', 'export * from "./provider-conformance.js";', 'export * from "./sse.js";', 'export * from "./tool-registry.js";'],
      "core index adds exactly provider-conformance, sse and tool-registry",
    );

    const baselineInfrastructure = [
      "logger",
      "config-store",
      "database",
      "migrations",
      "migrations/0001-baseline",
      "migrations/0002-sessions",
      "session-store",
      "diagnostics",
      "metrics",
    ]
      .map((name) => 'export * from "./' + name + '.js";')
      .sort();
    assert.equal(baselineInfrastructure.length, 9, "Wave 03 baseline infrastructure index has 9 re-export lines");
    const infraIndex = reexportLines(await readSource("packages/infrastructure/src/index.ts"));
    assert.equal(infraIndex.length, 10);
    for (const line of baselineInfrastructure) {
      assert.ok(infraIndex.includes(line), "missing baseline infrastructure re-export: " + line);
    }
    assert.deepEqual(
      infraIndex.filter((line) => !baselineInfrastructure.includes(line)).sort(),
      ['export * from "./migrations/0003-session-revisions.js";'],
      "infrastructure index adds exactly 0003",
    );

    assert.equal(reexportLines(await readSource("packages/contracts/src/index.ts")).length, 13, "contracts index unchanged");
    assert.equal(reexportLines(await readSource("packages/cli/src/index.ts")).length, 0, "cli index gains no re-exports");
  });

  it("exposes the Wave 04 symbols at runtime from built packages", () => {
    const core = coreApi as unknown as Record<string, unknown>;
    for (const name of [
      "encodeSseFrame",
      "decodeSseFrame",
      "encodeSseFrames",
      "parseSseFrames",
      "sseResponseHeaders",
      "cancelSseStream",
      "checkProviderAdapter",
    ]) {
      assert.equal(typeof core[name], "function", "@nexus/core must export function " + name);
    }
    assert.deepEqual(core.ProviderConformanceCheckIds, [
      "descriptor.shape",
      "capability.coherence",
      "invoke.contract",
      "stream.contract",
      "timeout.probe",
      "determinism",
    ]);

    const infrastructure = infrastructureApi as unknown as Record<string, unknown>;
    const migration = infrastructure.sessionRevisionsMigration as
      | { id?: unknown; up?: unknown; down?: unknown }
      | undefined;
    assert.ok(migration !== undefined && typeof migration === "object", "sessionRevisionsMigration must be exported");
    assert.equal(migration?.id, "0003_session_revisions");
    assert.equal(typeof migration?.up, "function");
    assert.equal(typeof migration?.down, "function");

    const fixture = fixtureApi as unknown as Record<string, unknown>;
    assert.equal(typeof fixture.createFixtureProviderFactory, "function");
    const descriptor = fixture.fixtureProviderDescriptor as { id?: unknown; contractVersion?: unknown } | undefined;
    assert.equal(descriptor?.id, "fixture.fixture-provider");
    assert.equal(descriptor?.contractVersion, "1.1.0");
  });
});

describe("Wave 04 dependency direction and cycle guards", () => {
  function specifiers(source: string): { external: string[]; local: string[] } {
    const edges = extractImports(source);
    return {
      external: [...new Set(edges.filter((edge) => !edge.specifier.startsWith(".")).map((edge) => edge.specifier))].sort(),
      local: [...new Set(edges.filter((edge) => edge.specifier.startsWith(".")).map((edge) => edge.specifier))].sort(),
    };
  }

  it("keeps sse.ts and provider-conformance.ts on contracts, node builtins and core-local imports", async () => {
    const sse = specifiers(await readSource("packages/core/src/sse.ts"));
    assert.deepEqual(sse.external, ["@nexus/contracts"], "sse.ts may import only @nexus/contracts externally");
    assert.deepEqual(sse.local, ["./stream-framing.js"], "sse.ts reuses core-local stream-framing");
    assert.equal(sse.local.every((specifier) => specifier.endsWith(".js")), true);

    const conformance = specifiers(await readSource("packages/core/src/provider-conformance.ts"));
    assert.deepEqual(conformance.external, ["@nexus/contracts", "node:util"]);
    assert.deepEqual(conformance.local, [], "provider-conformance.ts needs no core-local imports");
    assert.equal(
      conformance.external.every(
        (specifier) => specifier === "@nexus/contracts" || specifier.startsWith("node:"),
      ),
      true,
    );
    assert.equal(
      sse.external.every((specifier) => specifier === "@nexus/contracts" || specifier.startsWith("node:")),
      true,
    );
    for (const local of sse.local) {
      assert.equal(await exists("packages/core/src/" + local.replace(/^\.\//, "").replace(/\.js$/, ".ts")), true);
    }
  });

  it("keeps fixture-provider.ts on @nexus/contracts only and session-store.ts on the Database-only local import", async () => {
    const fixture = specifiers(await readSource("packages/cli/src/providers/fixture-provider.ts"));
    assert.deepEqual(fixture.external, ["@nexus/contracts"], "fixture-provider.ts imports only @nexus/contracts");
    assert.deepEqual(fixture.local, [], "fixture-provider.ts has no local imports");

    const sessionStore = specifiers(await readSource("packages/infrastructure/src/session-store.ts"));
    assert.deepEqual(sessionStore.external, ["@nexus/contracts"]);
    assert.deepEqual(sessionStore.local, ["./database.js"], "session-store.ts keeps its Database-only local import");
    const edges = extractImports(await readSource("packages/infrastructure/src/session-store.ts"));
    for (const edge of edges) {
      if (edge.specifier.startsWith(".")) {
        assert.equal(edge.specifier, "./database.js", "unexpected local import " + edge.specifier);
        assert.equal(edge.typeOnly, true, "Database import stays type-only");
      }
    }
  });

  it("keeps the full packages/*/src import graph acyclic and one-way", async () => {
    const allowed: Record<string, readonly string[]> = {
      contracts: [],
      infrastructure: ["@nexus/contracts"],
      core: ["@nexus/contracts", "@nexus/infrastructure"],
      cli: ["@nexus/contracts", "@nexus/infrastructure", "@nexus/core"],
    };
    const posixFiles = await allSourceFiles();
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

describe("Wave 04 documentation consistency", () => {
  it("indexes ADR-001..ADR-032 as Accepted with Wave 04 rows and matching ADR files", async () => {
    const index = await readSource("docs/architecture/adr/README.md");
    const rows = [...index.matchAll(/^\|\s*ADR-(\d{3})\s*\|(.+)$/gm)].map((match) => ({
      number: Number(match[1]),
      row: match[2] ?? "",
    }));
    const numbers = new Set(rows.map((entry) => entry.number));
    for (let n = 1; n <= 32; n += 1) {
      assert.ok(numbers.has(n), "ADR index must contain ADR-" + String(n).padStart(3, "0"));
    }
    for (const entry of rows) {
      assert.ok(
        entry.row.includes("Accepted"),
        "ADR-" + String(entry.number).padStart(3, "0") + " must be Accepted",
      );
    }
    const expectedRows = [
      { number: 30, terms: ["SSE", "StreamFrame"] },
      { number: 31, terms: ["conformance", "fixtures"] },
      { number: 32, terms: ["Optimistic session revision", "0003_session_revisions"] },
    ];
    for (const { number, terms } of expectedRows) {
      const row = rows.find((entry) => entry.number === number);
      assert.ok(row !== undefined, "missing ADR-" + String(number));
      for (const term of terms) {
        assert.ok(row.row.includes(term), "ADR-" + String(number) + " row must mention " + term);
      }
      assert.ok(row.row.includes("Wave 04"), "ADR-" + String(number) + " row must be tagged Wave 04");
    }
    const adrFiles = await readdir(join(repoRoot, "docs/architecture/adr"));
    for (let n = 1; n <= 32; n += 1) {
      const prefix = "ADR-" + String(n).padStart(3, "0") + "-";
      assert.ok(
        adrFiles.some((name) => name.startsWith(prefix) && name.endsWith(".md")),
        "missing ADR file for " + prefix,
      );
    }
  });

  it("keeps ADR-030 and docs/wave-04/sse-transport.md aligned with sse.ts", async () => {
    const adr = await readSource("docs/architecture/adr/ADR-030-sse-transport.md");
    const doc = await readSource("docs/wave-04/sse-transport.md");
    const source = await readSource("packages/core/src/sse.ts");
    const names = collectExportNames(source);
    for (const name of WAVE_04_NEW_EXPORTS["packages/core/src/sse.ts"] ?? []) {
      assert.ok(names.has(name), "sse.ts missing export " + name);
      assert.ok(adr.includes(name), "ADR-030 must document " + name);
      assert.ok(doc.includes(name), "docs/wave-04/sse-transport.md must document " + name);
    }
    for (const term of [
      "text/event-stream; charset=utf-8",
      "no-cache",
      "keep-alive",
      "ValidationError",
      "heartbeat",
      "done",
      "error",
      "cancel",
    ]) {
      assert.ok(doc.includes(term), "docs/wave-04/sse-transport.md missing " + term);
    }
    for (const term of ["ValidationError", "cancel", "heartbeat", "sseResponseHeaders", "content-type"]) {
      assert.ok(adr.includes(term), "ADR-030 missing " + term);
    }
  });

  it("keeps ADR-031 and docs/wave-04/provider-conformance.md aligned with the conformance kit and fixture provider", async () => {
    const adr = await readSource("docs/architecture/adr/ADR-031-provider-conformance-and-fixtures.md");
    const doc = await readSource("docs/wave-04/provider-conformance.md");
    const conformanceSource = await readSource("packages/core/src/provider-conformance.ts");
    const fixtureSource = await readSource("packages/cli/src/providers/fixture-provider.ts");
    for (const name of WAVE_04_NEW_EXPORTS["packages/core/src/provider-conformance.ts"] ?? []) {
      assert.ok(collectExportNames(conformanceSource).has(name), "provider-conformance.ts missing " + name);
      assert.ok(adr.includes(name), "ADR-031 must document " + name);
      assert.ok(doc.includes(name), "provider-conformance.md must document " + name);
    }
    for (const name of WAVE_04_NEW_EXPORTS["packages/cli/src/providers/fixture-provider.ts"] ?? []) {
      assert.ok(collectExportNames(fixtureSource).has(name), "fixture-provider.ts missing " + name);
      assert.ok(adr.includes(name), "ADR-031 must document " + name);
      assert.ok(doc.includes(name), "provider-conformance.md must document " + name);
    }
    for (const checkId of [
      "descriptor.shape",
      "capability.coherence",
      "invoke.contract",
      "stream.contract",
      "timeout.probe",
      "determinism",
    ]) {
      assert.ok(conformanceSource.includes(checkId), "provider-conformance.ts missing check id " + checkId);
      assert.ok(adr.includes(checkId), "ADR-031 missing check id " + checkId);
      assert.ok(doc.includes(checkId), "provider-conformance.md missing check id " + checkId);
    }
    for (const term of ["fixture.fixture-provider", "1.1.0", "chat.completion", "invalid-request", "provider-failed"]) {
      assert.ok(fixtureSource.includes(term), "fixture-provider.ts missing " + term);
      assert.ok(adr.includes(term), "ADR-031 missing " + term);
      assert.ok(doc.includes(term), "provider-conformance.md missing " + term);
    }
  });

  it("keeps ADR-032 and docs/wave-04/optimistic-revision.md aligned with migration 0003 and session-store.ts", async () => {
    const adr = await readSource("docs/architecture/adr/ADR-032-optimistic-session-revision.md");
    const doc = await readSource("docs/wave-04/optimistic-revision.md");
    const migrationSource = await readSource("packages/infrastructure/src/migrations/0003-session-revisions.ts");
    const storeSource = await readSource("packages/infrastructure/src/session-store.ts");
    for (const term of ["sessionRevisionsMigration", "0003_session_revisions", "revision INTEGER NOT NULL DEFAULT 1"]) {
      assert.ok(migrationSource.includes(term), "0003 migration missing " + term);
      assert.ok(adr.includes(term), "ADR-032 missing " + term);
      assert.ok(doc.includes(term), "optimistic-revision.md missing " + term);
    }
    for (const term of ["revision(", "updateStatus", "expectedRevision"]) {
      assert.ok(storeSource.includes(term), "session-store.ts missing " + term);
      assert.ok(adr.includes(term), "ADR-032 missing " + term);
      assert.ok(doc.includes(term), "optimistic-revision.md missing " + term);
    }
    for (const term of ["ConflictError", "NEXUS_CONFLICT", "invalid-options"]) {
      assert.ok(adr.includes(term), "ADR-032 missing " + term);
      assert.ok(doc.includes(term), "optimistic-revision.md missing " + term);
    }
    assert.ok(storeSource.includes("ConflictError"), "session-store.ts must use ConflictError");
    assert.ok(storeSource.includes("invalid-options"), "session-store.ts must use invalid-options");
    assert.ok(storeSource.includes("archive(") && storeSource.includes("restore("), "archive/restore remain in store");
    assert.ok(doc.includes("archive") && doc.includes("restore"), "optimistic-revision.md documents archive/restore");
  });

  it("lists the Wave 04 suites in contracts.md section 9 and every listed file exists", async () => {
    const contracts = await readSource("docs/architecture/contracts.md");
    const start = contracts.indexOf("## 9. Contract tests");
    assert.ok(start >= 0, "contracts.md must have section 9");
    const end = contracts.indexOf("## 10.", start);
    const section9 = end > start ? contracts.slice(start, end) : contracts.slice(start);
    assert.ok(section9.includes("Wave 04"), "contracts.md section 9 must have Wave 04 rows");
    const suites = [
      "packages/core/test/sse.test.ts",
      "packages/core/test/provider-conformance.test.ts",
      "packages/cli/test/fixture-provider.test.ts",
      "packages/infrastructure/test/session-revision.test.ts",
      "tests/wave-04-boundaries.test.ts",
    ];
    for (const suite of suites) {
      assert.ok(section9.includes(suite), "contracts.md section 9 must list " + suite);
      assert.ok(await exists(suite), "suite listed in contracts.md must exist: " + suite);
    }
    for (const doc of [
      "docs/wave-04/sse-transport.md",
      "docs/wave-04/provider-conformance.md",
      "docs/wave-04/optimistic-revision.md",
    ]) {
      assert.ok(await exists(doc), "missing Wave 04 doc " + doc);
    }
  });
});

describe("Wave 04 CI, typecheck and root suite guards", () => {
  it("runs npm run verify on an ubuntu+windows matrix and collects/typechecks tests/**", async () => {
    const ci = await readSource(".github/workflows/ci.yml");
    assert.match(ci, /ubuntu-latest/);
    assert.match(ci, /windows-latest/);
    assert.match(ci, /os:\s*\[[^\]]*ubuntu-latest[^\]]*windows-latest[^\]]*\]/);
    assert.match(ci, /name:\s*verify \(\$\{\{\s*matrix\.os\s*\}\}\)/);
    assert.match(ci, /npm run verify/);
    assert.match(ci, /node-version:\s*"24"/);

    const runner = await readSource("scripts/test.mjs");
    assert.ok(runner.includes('collectTests(join(root, "tests"), files)'));
    assert.ok(runner.includes('collectTests(join(packagesDir, entry.name, "test"), files)'));
    assert.ok(runner.includes('endsWith(".test.ts")'));
    assert.ok(runner.includes("files.sort()"));

    const config = JSON.parse(await readSource("tsconfig.tests.json")) as { include?: string[] };
    assert.ok(Array.isArray(config.include));
    assert.ok(config.include.includes("tests/**/*.ts"));
    assert.ok(config.include.includes("packages/*/test/**/*.ts"));

    const pkg = JSON.parse(await readSource("package.json")) as { scripts?: Record<string, string> };
    assert.equal(pkg.scripts?.test, "node scripts/test.mjs");
    const verify = pkg.scripts?.verify ?? "";
    for (const step of ["format:check", "lint", "build", "typecheck", "test"]) {
      assert.match(verify, new RegExp(step), "verify must include " + step);
    }
  });

  it("ships the five Wave 04 root QA suites with no skipped, only or todo tests", async () => {
    const testFiles = await readdir(join(repoRoot, "tests"));
    for (const file of WAVE_04_ROOT_SUITES) {
      assert.ok(testFiles.includes(file), "tests/" + file + " must exist");
      const source = await readSource("tests/" + file);
      for (const forbidden of [
        /\.skip\s*\(/,
        /\.only\s*\(/,
        /\.todo\s*\(/,
        /skip:\s*true/,
        /only:\s*true/,
        /todo:\s*true/,
      ]) {
        assert.equal(
          forbidden.test(source),
          false,
          "tests/" + file + " must not skip/only/todo: " + String(forbidden),
        );
      }
      assert.ok(/^\s*(?:it|describe)\(/m.test(source), "tests/" + file + " must contain tests");
    }
  });
});
