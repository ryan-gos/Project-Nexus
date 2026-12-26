import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import {
  AgentError,
  AgentEventTypes,
  AgentStates,
  CONTRACT_VERSION,
  ContractRegistry,
  CoreEventTypes,
  ErrorCodes,
  NexusError,
  ProviderError,
  ProviderErrorCategories,
  SessionEventTypes,
  ToolPermissions,
  type AgentAdapter,
  type AgentProviderPort,
  type AgentResponse,
  type ProviderAdapter,
  type ProviderDescriptor,
  type ProviderRequest,
  type ProviderResponse,
} from "@nexus/contracts";
import {
  AgentRegistry,
  AgentRuntime,
  ProviderRuntime,
  assertAgentTransition,
  assertToolAllowed,
} from "@nexus/core";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

async function readSource(path: string): Promise<string> {
  return await readFile(join(repoRoot, path), "utf8");
}

interface ImportEdge {
  specifier: string;
  typeOnly: boolean;
  line: number;
}

/**
 * Extracts static import / export-from edges from TypeScript source.
 * Handles multi-line import blocks; ignores local export lists without a specifier.
 */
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

function relativeModule(specifier: string): string | undefined {
  const match = /^\.\/([a-z0-9-]+)\.js$/.exec(specifier);
  return match !== null ? match[1] : undefined;
}

function request(providerId: string, modelId: string): ProviderRequest {
  return { model: { providerId, modelId }, messages: [{ role: "user", content: "hello" }] };
}

function providerAdapterFor(
  id: string,
  methods: Partial<ProviderAdapter> = {},
  capabilities: ProviderDescriptor["capabilities"] = [{ id: "chat.completion", version: "1.0.0" }],
): ProviderAdapter {
  return {
    descriptor: {
      id,
      name: "QA Provider " + id,
      version: "1.0.0",
      contractVersion: "1.1.0",
      capabilities,
    },
    ...methods,
  };
}

function providerRuntimeWith(adapter: ProviderAdapter): ProviderRuntime {
  return new ProviderRuntime({
    registry: {
      has: () => true,
      list: () => [adapter.descriptor.id],
      async create() {
        return adapter;
      },
    },
  });
}

// ---------------------------------------------------------------------------
// Wave 02-A baseline export snapshot (commit 1a691de), embedded as constants.
// Do not depend on git at test runtime.
// ---------------------------------------------------------------------------

const WAVE_02A_BASELINE_EXPORTS: Record<string, readonly string[]> = {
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
    "ProviderInvokeOptions",
  ],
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
    "AgentStates",
    "AgentState",
    "ToolPermissions",
    "ToolPermission",
    "AgentToolSpec",
    "AgentTaskInput",
    "AgentTaskOutput",
    "AgentExecutionContext",
    "AgentRunHandle",
    "AgentEventTypes",
    "AgentEventType",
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
    "assertDomainContractCompatible",
  ],
  "packages/core/src/provider-runtime.ts": [
    "ProviderRequestValidationIssue",
    "validateProviderRequest",
    "invokeProvider",
    "collectProviderStream",
  ],
  "packages/core/src/agent-runtime.ts": [
    "AgentStateTransitions",
    "isAgentState",
    "assertAgentTransition",
    "AgentStateMachine",
    "AgentRunCreateOptions",
    "AgentRunController",
    "createAgentRun",
  ],
  "packages/core/src/session-runtime.ts": [
    "SessionStateTransitions",
    "isSessionStatus",
    "assertSessionTransition",
    "SessionStateMachine",
    "InMemorySessionStoreOptions",
    "InMemorySessionStore",
  ],
  "packages/core/src/provider-registry.ts": [
    "CapabilitySet",
    "ProviderRegistryDeps",
    "ProviderRegistry",
  ],
  "packages/core/src/kernel.ts": ["KernelOptions", "ModuleHealth", "KernelHealth", "NexusKernel"],
  "packages/core/src/services.ts": ["ServiceContainer"],
  "packages/core/src/lifecycle.ts": [
    "KernelStates",
    "KernelState",
    "LifecycleListener",
    "LifecycleMachine",
    "canTransitionModule",
    "assertModuleTransition",
  ],
  "packages/core/src/event-bus.ts": ["EventBusOptions", "EventBus"],
  "packages/core/src/config.ts": ["ConfigServiceOptions", "ConfigService"],
  "packages/core/src/core-config.ts": [
    "CoreConfig",
    "CORE_CONFIG_KEY",
    "CORE_CONFIG_VERSION",
    "coreConfigDefinition",
  ],
  "packages/core/src/module-registry.ts": ["validateModuleDefinition", "ModuleRegistry"],
  "packages/core/src/workspace.ts": [
    "WORKSPACE_MANIFEST_FILE",
    "WORKSPACE_FILES_DIR",
    "WORKSPACE_SCHEMA_VERSION",
    "WorkspaceManifest",
    "CreateWorkspaceOptions",
    "parseWorkspaceManifest",
    "Workspace",
    "WorkspaceServiceDeps",
    "WorkspaceService",
  ],
};

const WAVE_02A_BASELINE_INDEX_MODULES = [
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

// Additive public exports expected on top of the 1a691de baseline: Wave 02-B plus the
// approved additive Wave 02-C/02-D runtime event and error-category contracts.
const WAVE_02B_EXPECTED_ADDITIONS: Record<string, readonly string[]> = {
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
  "packages/contracts/src/agent.ts": [
    "AgentProviderPort",
    "AgentToolDecision",
    "AgentToolPolicy",
    "AgentRunEventBase",
    "AgentRunStartedEventPayload",
    "AgentRunSucceededEventPayload",
    "AgentRunFailedEventPayload",
    "AgentRunCancelledEventPayload",
    "AgentRunEventPayload",
  ],
  "packages/contracts/src/contract.ts": [],
  "packages/core/src/provider-runtime.ts": [
    "ProviderRuntimeRegistry",
    "ProviderRuntimeOptions",
    "PROVIDER_RUNTIME_MODULE_ID",
    "PROVIDER_RUNTIME_SERVICE_KEY",
    "ProviderRuntime",
    "createProviderRuntimeModule",
  ],
  "packages/core/src/agent-runtime.ts": [
    "AGENT_ID_PATTERN",
    "AgentFactoryRegistrationOptions",
    "AgentRegistryDeps",
    "AgentRegistry",
    "evaluateToolPermission",
    "DefaultAgentToolPolicy",
    "assertToolAllowed",
    "AgentRuntimeOptions",
    "AgentRuntimeRunOptions",
    "AgentRuntime",
  ],
};

// ===========================================================================
// Additive-only public API vs Wave 02-A baseline (commit 1a691de)
// ===========================================================================

describe("Wave 02-B additive-only public API vs Wave 02-A baseline", () => {
  it("keeps every baseline export (removed/renamed = 0) and adds only the expected Wave 02-B..02-D exports", async () => {
    for (const [file, baseline] of Object.entries(WAVE_02A_BASELINE_EXPORTS)) {
      const current = collectExportNames(await readSource(file));
      const removed = baseline.filter((name) => !current.has(name));
      assert.deepEqual(removed, [], file + " removed or renamed baseline exports: " + removed.join(", "));
      const baselineSet = new Set(baseline);
      const additions = [...current].filter((name) => !baselineSet.has(name)).sort();
      const expected = [...(WAVE_02B_EXPECTED_ADDITIONS[file] ?? [])].sort();
      assert.deepEqual(additions, expected, file + " unexpected Wave 02-B public exports");
    }
    const indexSource = await readSource("packages/core/src/index.ts");
    for (const moduleName of WAVE_02A_BASELINE_INDEX_MODULES) {
      assert.ok(
        indexSource.includes('export * from "./' + moduleName + '.js";'),
        "core index must keep re-exporting " + moduleName + ".js",
      );
    }
  });

  it("keeps contract versions unchanged and limits agent contract shape changes to optional members", async () => {
    assert.equal(CONTRACT_VERSION, "1.0.0");
    assert.equal(ContractRegistry.provider, "1.1.0");
    assert.equal(ContractRegistry.agent, "1.1.0");
    assert.equal(ContractRegistry.session, "1.1.0");
    const agentSource = await readSource("packages/contracts/src/agent.ts");
    assert.match(agentSource, /context\?:\s*AgentExecutionContext/);
    assert.match(agentSource, /provider\?:\s*AgentProviderPort/);
    const providerSource = await readSource("packages/contracts/src/provider.ts");
    assert.match(providerSource, /invoke\?\(/);
    assert.match(providerSource, /stream\?\(/);
    assert.match(providerSource, /listModels\?\(/);
  });
});

// ===========================================================================
// Dependency direction and acyclicity
// ===========================================================================

describe("Wave 02-B dependency direction and acyclicity", () => {
  it("keeps provider.ts free of agent/session and agent.ts type-only to logger/provider/version", async () => {
    const providerEdges = extractImports(await readSource("packages/contracts/src/provider.ts"));
    for (const edge of providerEdges) {
      const target = relativeModule(edge.specifier) ?? "";
      assert.ok(
        target !== "agent" && target !== "session" && target !== "provider",
        "provider.ts:" + edge.line + " must not import agent/session/self, found " + edge.specifier,
      );
    }
    const agentEdges = extractImports(await readSource("packages/contracts/src/agent.ts"));
    const allowedAgentTargets = new Set(["logger", "provider", "version"]);
    for (const edge of agentEdges) {
      const target = relativeModule(edge.specifier) ?? "";
      assert.ok(
        allowedAgentTargets.has(target),
        "agent.ts:" + edge.line + " may import only logger/provider/version types, found " + edge.specifier,
      );
      assert.equal(
        edge.typeOnly,
        true,
        "agent.ts:" + edge.line + " must use type-only syntax for " + edge.specifier,
      );
    }
    assert.ok(
      agentEdges.some((edge) => edge.typeOnly && relativeModule(edge.specifier) === "provider"),
      "agent.ts must keep its type-only edge to provider",
    );
  });

  it("keeps provider-runtime.ts on @nexus/contracts + node:perf_hooks only and agent-runtime.ts on @nexus/contracts only", async () => {
    const providerRuntimeSource = await readSource("packages/core/src/provider-runtime.ts");
    const providerRuntimeEdges = extractImports(providerRuntimeSource);
    const providerRuntimeNonNode = providerRuntimeEdges.filter((edge) => !edge.specifier.startsWith("node:"));
    assert.deepEqual(
      [...new Set(providerRuntimeNonNode.map((edge) => edge.specifier))],
      ["@nexus/contracts"],
      "provider-runtime.ts may import only @nexus/contracts and node builtins",
    );
    const providerRuntimeNode = [
      ...new Set(
        providerRuntimeEdges
          .filter((edge) => edge.specifier.startsWith("node:"))
          .map((edge) => edge.specifier),
      ),
    ];
    assert.deepEqual(providerRuntimeNode, ["node:perf_hooks"]);
    for (const edge of providerRuntimeEdges) {
      assert.equal(
        /provider-registry|agent-runtime|session-runtime|workspace|kernel/.test(edge.specifier),
        false,
        "provider-runtime.ts:" + edge.line + " must not import " + edge.specifier,
      );
    }

    const agentRuntimeSource = await readSource("packages/core/src/agent-runtime.ts");
    const agentRuntimeEdges = extractImports(agentRuntimeSource);
    const agentRuntimeNonNode = agentRuntimeEdges.filter((edge) => !edge.specifier.startsWith("node:"));
    assert.deepEqual(
      [...new Set(agentRuntimeNonNode.map((edge) => edge.specifier))],
      ["@nexus/contracts"],
      "agent-runtime.ts may import only @nexus/contracts",
    );
    for (const edge of agentRuntimeEdges) {
      assert.equal(
        /provider-runtime|provider-registry|agent-runtime|session-runtime/.test(edge.specifier),
        false,
        "agent-runtime.ts:" + edge.line + " must not cross-import another runtime module (" + edge.specifier + ")",
      );
    }
    for (const forbidden of [
      "ProviderRuntime",
      "ProviderRegistry",
      "ProviderFactory",
      "createAdapter",
      "disposeAll",
    ]) {
      assert.equal(
        agentRuntimeSource.includes(forbidden),
        false,
        "agent-runtime.ts must not reference provider runtime symbol " + forbidden,
      );
    }
  });

  it("keeps the full packages/*/src import graph acyclic and direction contracts <- infrastructure <- core <- cli", async () => {
    const packagesDir = join(repoRoot, "packages");
    const pkgEntries = (await readdir(packagesDir, { withFileTypes: true })).filter((entry) =>
      entry.isDirectory(),
    );
    const allowedInternal: Record<string, readonly string[]> = {
      contracts: [],
      infrastructure: ["@nexus/contracts"],
      core: ["@nexus/contracts", "@nexus/infrastructure"],
      cli: ["@nexus/contracts", "@nexus/infrastructure", "@nexus/core"],
    };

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
          if (entry.name === "dist" || entry.name === "node_modules") continue;
          await collectTs(full, files);
        } else if (entry.isFile() && entry.name.endsWith(".ts")) {
          files.push(full);
        }
      }
    }

    function normalizePosix(baseDir: string, specifier: string): string {
      const target = specifier.replace(/\.js$/, ".ts");
      const segments = (baseDir + "/" + target).split("/");
      const out: string[] = [];
      for (const segment of segments) {
        if (segment === "" || segment === ".") continue;
        if (segment === "..") {
          out.pop();
          continue;
        }
        out.push(segment);
      }
      return out.join("/");
    }

    const graph = new Map<string, string[]>();
    const directionViolations: string[] = [];

    for (const pkg of pkgEntries) {
      const pkgName = pkg.name;
      const allowed = allowedInternal[pkgName];
      assert.ok(allowed !== undefined, "no dependency rule registered for packages/" + pkgName);
      const files: string[] = [];
      await collectTs(join(packagesDir, pkgName, "src"), files);
      for (const file of files) {
        const content = await readFile(file, "utf8");
        const rel = relative(repoRoot, file).split(sep).join("/");
        const baseDir = rel.slice(0, rel.lastIndexOf("/"));
        const edges = new Set<string>();
        for (const edge of extractImports(content)) {
          const specifier = edge.specifier;
          if (specifier.startsWith("node:")) continue;
          if (specifier.startsWith("@nexus/")) {
            const targetPkg = specifier.slice("@nexus/".length);
            if (targetPkg === pkgName) {
              directionViolations.push(rel + ":" + edge.line + " self-imports " + specifier);
            } else if (!allowed.includes(specifier)) {
              directionViolations.push(
                rel + ":" + edge.line + " imports " + specifier + " (violates direction for @nexus/" + pkgName + ")",
              );
            }
            edges.add("packages/" + targetPkg + "/src/index.ts");
            continue;
          }
          if (specifier.startsWith(".")) {
            const target = normalizePosix(baseDir, specifier);
            if (!target.startsWith("packages/" + pkgName + "/")) {
              directionViolations.push(rel + ":" + edge.line + " relative import escapes package: " + specifier);
            }
            edges.add(target);
            continue;
          }
          directionViolations.push(
            rel + ":" + edge.line + " external dependency " + specifier + " is not permitted",
          );
        }
        graph.set(rel, [...edges]);
      }
    }

    assert.deepEqual(directionViolations, [], "dependency direction violations:\n" + directionViolations.join("\n"));

    const visiting = new Set<string>();
    const visited = new Set<string>();
    const stack: string[] = [];
    const findCycle = (node: string): string[] | undefined => {
      if (visiting.has(node)) {
        const start = stack.indexOf(node);
        return [...stack.slice(start), node];
      }
      if (visited.has(node)) return undefined;
      visiting.add(node);
      stack.push(node);
      for (const next of graph.get(node) ?? []) {
        const cycle = findCycle(next);
        if (cycle !== undefined) return cycle;
      }
      stack.pop();
      visiting.delete(node);
      visited.add(node);
      return undefined;
    };

    const cycles: string[] = [];
    for (const node of graph.keys()) {
      const cycle = findCycle(node);
      if (cycle !== undefined) cycles.push(cycle.join(" -> "));
    }
    assert.deepEqual(cycles, [], "import cycles detected:\n" + cycles.join("\n"));
  });
});

// ===========================================================================
// Error and event consistency
// ===========================================================================

describe("Wave 02-B error and event consistency", () => {
  it("keeps ProviderError codes and B1 categories inside the documented union", async () => {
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
    assert.equal(ErrorCodes.PROVIDER, "NEXUS_PROVIDER");
    const seen = new Set<string>();
    const capture = (error: unknown): void => {
      assert.ok(error instanceof ProviderError, "expected ProviderError");
      assert.ok(error instanceof NexusError);
      assert.equal(error.name, "ProviderError");
      assert.equal(error.code, ErrorCodes.PROVIDER);
      const category = error.details?.category;
      assert.equal(typeof category, "string");
      assert.ok(
        ProviderErrorCategories.includes(category as (typeof ProviderErrorCategories)[number]),
        "ProviderError category " + String(category) + " must be documented",
      );
      seen.add(category as string);
    };

    const bare = new ProviderRuntime({
      registry: {
        has: () => false,
        list: () => [],
        async create() {
          throw new Error("unused");
        },
      },
    });
    await assert.rejects(bare.invoke(request("missing", "m")), (error: unknown) => {
      capture(error);
      return true;
    });

    const gated = providerRuntimeWith(
      providerAdapterFor("gated", {}, [{ id: "tools", version: "1.0.0" }]),
    );
    await gated.createAdapter("gated");
    await assert.rejects(gated.invoke(request("gated", "m")), (error: unknown) => {
      capture(error);
      return true;
    });

    const listed = providerRuntimeWith(
      providerAdapterFor("listed", {
        async listModels() {
          return [{ providerId: "listed", modelId: "allowed" }];
        },
        async invoke() {
          return { content: "ok", finishReason: "stop" };
        },
      }),
    );
    await listed.createAdapter("listed");
    await listed.refreshModels("listed");
    await assert.rejects(listed.invoke(request("listed", "other")), (error: unknown) => {
      capture(error);
      return true;
    });

    const failing = providerRuntimeWith(
      providerAdapterFor("failing", {
        async invoke() {
          throw new Error("boom");
        },
      }),
    );
    await failing.createAdapter("failing");
    await assert.rejects(failing.invoke(request("failing", "m")), (error: unknown) => {
      capture(error);
      return true;
    });

    const hanging = providerRuntimeWith(
      providerAdapterFor("hanging", {
        invoke() {
          return new Promise<ProviderResponse>(() => undefined);
        },
      }),
    );
    await hanging.createAdapter("hanging");
    await assert.rejects(
      hanging.invoke(request("hanging", "m"), { timeoutMs: 20 }),
      (error: unknown) => {
        capture(error);
        return true;
      },
    );

    const cancelling = providerRuntimeWith(
      providerAdapterFor("cancelling", {
        invoke() {
          return new Promise<ProviderResponse>(() => undefined);
        },
      }),
    );
    await cancelling.createAdapter("cancelling");
    const controller = new AbortController();
    const pending = cancelling.invoke(request("cancelling", "m"), { signal: controller.signal });
    controller.abort();
    await assert.rejects(pending, (error: unknown) => {
      capture(error);
      return true;
    });

    const streaming = providerRuntimeWith(
      providerAdapterFor("streaming", {
        async *stream() {
          yield { type: "start" };
          yield {
            type: "error",
            error: { message: "slow down", category: "rate-limit", retryable: true },
          };
        },
      }),
    );
    await streaming.createAdapter("streaming");
    await assert.rejects(
      async () => {
        for await (const _event of streaming.stream(request("streaming", "m"))) {
          // unreachable
        }
      },
      (error: unknown) => {
        capture(error);
        return true;
      },
    );

    assert.deepEqual([...seen].sort(), [
      "cancelled",
      "invalid-request",
      "provider-failed",
      "rate-limit",
      "timeout",
    ]);
  });

  it("keeps AgentError codes and B2 categories inside the documented set", async () => {
    const documented = new Set([
      "invalid-transition",
      "cancelled",
      "timeout",
      "agent-failed",
      "tool-denied",
    ]);
    assert.equal(ErrorCodes.AGENT, "NEXUS_AGENT");
    assert.notEqual(ErrorCodes.AGENT, ErrorCodes.PROVIDER);
    const seen = new Set<string>();
    const capture = (error: unknown): void => {
      assert.ok(error instanceof AgentError, "expected AgentError");
      assert.ok(error instanceof NexusError);
      assert.equal(error.name, "AgentError");
      assert.equal(error.code, ErrorCodes.AGENT);
      const category = error.details?.category;
      assert.equal(typeof category, "string");
      assert.ok(
        documented.has(category as string),
        "AgentError category " + String(category) + " must be documented",
      );
      seen.add(category as string);
    };

    assert.throws(
      () => assertAgentTransition("succeeded", "running"),
      (error: unknown) => {
        capture(error);
        return true;
      },
    );
    assert.throws(
      () => assertToolAllowed({ name: "shell", permission: "deny" }),
      (error: unknown) => {
        capture(error);
        return true;
      },
    );

    const registry = new AgentRegistry();
    registry.registerFactory({
      agentId: "agent.fail",
      create() {
        throw new Error("factory boom");
      },
    });
    const hangAdapter: AgentAdapter = {
      descriptor: {
        id: "agent.hang",
        name: "Hang",
        version: "1.0.0",
        capabilities: [],
      },
      run() {
        return new Promise<AgentResponse>(() => undefined);
      },
    };
    registry.registerFactory({
      agentId: "agent.hang",
      create() {
        return hangAdapter;
      },
    });
    const runtime = new AgentRuntime({ registry });

    await assert.rejects(runtime.run("agent.fail", { task: "hi" }), (error: unknown) => {
      capture(error);
      return true;
    });

    const cancelled = await runtime.run("agent.hang", { task: "wait" });
    cancelled.cancel("stop");
    await assert.rejects(cancelled.result(), (error: unknown) => {
      capture(error);
      return true;
    });

    const timed = await runtime.run("agent.hang", { task: "wait" }, { timeoutMs: 20 });
    await assert.rejects(timed.result(), (error: unknown) => {
      capture(error);
      return true;
    });

    assert.deepEqual([...seen].sort(), [
      "agent-failed",
      "cancelled",
      "invalid-transition",
      "timeout",
      "tool-denied",
    ]);
  });

  it("keeps reserved event constants unique and namespaced with no Wave 02-B events added", () => {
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
    const all = [...agentValues, ...sessionValues, ...coreValues];
    assert.equal(new Set(agentValues).size, agentValues.length);
    assert.equal(new Set(sessionValues).size, sessionValues.length);
    assert.equal(new Set(coreValues).size, coreValues.length);
    assert.equal(new Set(all).size, all.length, "event names must not collide");
    for (const value of agentValues) assert.match(value, /^nexus\.agent\./);
    for (const value of sessionValues) assert.match(value, /^nexus\.session\./);
    for (const value of coreValues) assert.match(value, /^nexus\.core\./);
    assert.equal(CoreEventTypes.ProviderRegistered, "nexus.core.provider.registered");
    assert.equal(CoreEventTypes.ProviderCreated, "nexus.core.provider.created");
    assert.ok(
      !coreValues.some((value) => value.startsWith("nexus.provider.")),
      "no nexus.provider.* runtime events exist in Wave 02-B",
    );
    assert.deepEqual([...AgentStates], ["created", "running", "succeeded", "failed", "cancelled"]);
    assert.deepEqual([...ToolPermissions], ["allow", "deny", "ask"]);
  });
});

// ===========================================================================
// CI and typecheck coverage of root tests
// ===========================================================================

describe("Wave 02-B CI and typecheck coverage of root tests", () => {
  it("scripts/test.mjs collects tests/**/*.test.ts", async () => {
    const source = await readSource("scripts/test.mjs");
    const lines = source.split(/\r?\n/);
    const testsDirLine =
      lines.findIndex((line) => line.includes('collectTests(join(root, "tests"), files)')) + 1;
    assert.ok(testsDirLine > 0, "scripts/test.mjs must collect the root tests/ directory");
    const testSuffixLine = lines.findIndex((line) => line.includes('endsWith(".test.ts")')) + 1;
    assert.ok(testSuffixLine > 0, "scripts/test.mjs must match *.test.ts files");
  });

  it("tsconfig.tests.json includes tests/**/*.ts and packages/*/test/**/*.ts", async () => {
    const config = JSON.parse(await readSource("tsconfig.tests.json")) as { include?: string[] };
    assert.ok(Array.isArray(config.include), "tsconfig.tests.json must declare include");
    assert.ok(
      config.include.includes("tests/**/*.ts"),
      "tsconfig.tests.json include must contain tests/**/*.ts",
    );
    assert.ok(
      config.include.includes("packages/*/test/**/*.ts"),
      "tsconfig.tests.json include must contain packages/*/test/**/*.ts",
    );
  });

  it("CI runs npm run verify and package scripts keep the full gate", async () => {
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
