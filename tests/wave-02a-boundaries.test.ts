import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import {
  AgentError,
  AgentEventTypes,
  AgentStates,
  CoreEventTypes,
  ErrorCodes,
  ProviderError,
  SessionError,
  SessionEventTypes,
  SessionStatuses,
  NexusError,
} from "@nexus/contracts";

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
 * Handles multi-line import blocks; ignores local `export { ... }` without a specifier.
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
    const specifier = fromMatch !== null ? fromMatch[1] : sideEffectMatch !== null ? sideEffectMatch[1] : undefined;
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

// ---------------------------------------------------------------------------
// Wave 01.1 baseline export snapshot (commit 90c5ce6), embedded as constants.
// Do not depend on git at test runtime.
// ---------------------------------------------------------------------------

const CONTRACT_BASELINE_EXPORTS: Record<string, readonly string[]> = {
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
  ],
  "packages/contracts/src/session.ts": [
    "SessionRoles",
    "SessionRole",
    "SessionDescriptor",
    "SessionMessage",
    "CreateSessionInput",
    "AppendMessageInput",
    "SessionStore",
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
  ],
};

const CORE_BASELINE_INDEX_MODULES = [
  "services",
  "lifecycle",
  "event-bus",
  "config",
  "core-config",
  "module-registry",
  "provider-registry",
  "workspace",
  "kernel",
] as const;

const CORE_BASELINE_EXPORTS: Record<string, readonly string[]> = {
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
  "packages/core/src/provider-registry.ts": ["CapabilitySet", "ProviderRegistryDeps", "ProviderRegistry"],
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
  "packages/core/src/kernel.ts": ["KernelOptions", "ModuleHealth", "KernelHealth", "NexusKernel"],
};

// Additive Wave 02-A public exports (expected to exist on top of the baseline).
const EXPECTED_ADDITIVE_EXPORTS: Record<string, readonly string[]> = {
  "packages/contracts/src/provider.ts": [
    "ModelId",
    "ModelRef",
    "ModelCapabilityDescriptor",
    "ModelMetadata",
    "ProviderContentPart",
    "ProviderMessageRole",
    "ProviderMessageRoles",
    "ProviderMessage",
    "ToolDefinition",
    "ToolCall",
    "ToolCallResult",
    "ProviderTokenUsage",
    "ProviderRequest",
    "ProviderResponse",
    "ProviderFinishReason",
    "ProviderFinishReasons",
    "ProviderStreamEvent",
    "ProviderInvokeOptions",
    "ProviderErrorCategory",
    "ProviderErrorCategories",
  ],
  "packages/contracts/src/agent.ts": [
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
  "packages/contracts/src/session.ts": [
    "SessionStatuses",
    "SessionStatus",
    "SessionCheckpoint",
    "ResumeOptions",
    "ResumeResult",
    "SessionEventTypes",
    "SessionEventType",
  ],
  "packages/contracts/src/errors.ts": ["AgentError", "SessionError"],
  "packages/contracts/src/contract.ts": [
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
};

describe("Wave 02-A additive-only public API vs Wave 01.1 baseline", () => {
  it("keeps every baseline export of provider/agent/session/contract/errors (removed/renamed = 0)", async () => {
    const removed: string[] = [];
    for (const [file, expected] of Object.entries(CONTRACT_BASELINE_EXPORTS)) {
      const current = collectExportNames(await readSource(file));
      for (const name of expected) {
        if (!current.has(name)) removed.push(file + " :: " + name);
      }
    }
    assert.deepEqual(removed, [], "baseline exports removed or renamed: " + removed.join(", "));
  });

  it("keeps every baseline core export and index re-export, with runtime modules added additively", async () => {
    const removed: string[] = [];
    for (const [file, expected] of Object.entries(CORE_BASELINE_EXPORTS)) {
      const current = collectExportNames(await readSource(file));
      for (const name of expected) {
        if (!current.has(name)) removed.push(file + " :: " + name);
      }
    }
    assert.deepEqual(removed, [], "baseline core exports removed or renamed: " + removed.join(", "));

    const indexSource = await readSource("packages/core/src/index.ts");
    for (const moduleName of CORE_BASELINE_INDEX_MODULES) {
      assert.ok(
        indexSource.includes('export * from "./' + moduleName + '.js";'),
        "core index must keep re-exporting " + moduleName + ".js",
      );
    }
    for (const added of ["provider-runtime", "agent-runtime", "session-runtime"]) {
      assert.ok(
        indexSource.includes('export * from "./' + added + '.js";'),
        "core index must export the additive " + added + " module",
      );
    }
  });

  it("exposes all expected Wave 02-A additive exports", async () => {
    const missing: string[] = [];
    for (const [file, expected] of Object.entries(EXPECTED_ADDITIVE_EXPORTS)) {
      const current = collectExportNames(await readSource(file));
      for (const name of expected) {
        if (!current.has(name)) missing.push(file + " :: " + name);
      }
    }
    assert.deepEqual(missing, [], "expected Wave 02-A exports missing: " + missing.join(", "));
  });
});

describe("Wave 02-A dependency direction and acyclicity", () => {
  it("keeps session.ts import-free, provider.ts free of agent/session, and agent.ts type-only to logger/provider/version", async () => {
    const sessionEdges = extractImports(await readSource("packages/contracts/src/session.ts"));
    assert.deepEqual(sessionEdges, [], "session.ts must import nothing");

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

  it("keeps the three core runtime modules importing only @nexus/contracts and no cross-runtime edges", async () => {
    const runtimeFiles = [
      "packages/core/src/provider-runtime.ts",
      "packages/core/src/agent-runtime.ts",
      "packages/core/src/session-runtime.ts",
    ];
    const report: Record<string, string[]> = {};
    for (const file of runtimeFiles) {
      const edges = extractImports(await readSource(file));
      const nonNode = edges.filter((edge) => !edge.specifier.startsWith("node:"));
      report[file] = [...new Set(nonNode.map((edge) => edge.specifier))];
      for (const edge of nonNode) {
        assert.ok(
          edge.specifier === "@nexus/contracts",
          file + ":" + edge.line + " may import only @nexus/contracts (or node builtins), found " +
            edge.specifier,
        );
        assert.ok(
          !edge.specifier.includes("provider-runtime") &&
            !edge.specifier.includes("agent-runtime") &&
            !edge.specifier.includes("session-runtime"),
          file + ":" + edge.line + " must not cross-import another runtime module (" + edge.specifier + ")",
        );
      }
    }
    assert.deepEqual(report, {
      "packages/core/src/provider-runtime.ts": ["@nexus/contracts"],
      "packages/core/src/agent-runtime.ts": ["@nexus/contracts"],
      "packages/core/src/session-runtime.ts": ["@nexus/contracts"],
    });
  });

  it("keeps the full packages/*/src import graph acyclic and direction contracts <- infrastructure <- core <- cli", async () => {
    const packagesDir = join(repoRoot, "packages");
    const pkgEntries = (await readdir(packagesDir, { withFileTypes: true })).filter((entry) => entry.isDirectory());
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
          directionViolations.push(rel + ":" + edge.line + " external dependency " + specifier + " is not permitted");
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

describe("Wave 02-A error, event and lifecycle consistency", () => {
  it("keeps AgentError/SessionError/ProviderError codes and NexusError inheritance consistent", () => {
    const agentError = new AgentError("agent failure", {
      details: { category: "invalid-transition" },
      cause: new Error("root"),
    });
    assert.equal(agentError.name, "AgentError");
    assert.equal(agentError.code, ErrorCodes.AGENT);
    assert.equal(agentError.code, "NEXUS_AGENT");
    assert.ok(agentError instanceof NexusError);
    assert.equal(agentError.details?.category, "invalid-transition");
    assert.equal(agentError.cause instanceof Error, true);
    assert.equal(agentError.toJSON().code, "NEXUS_AGENT");

    const sessionError = new SessionError("session failure", {
      details: { category: "not-found" },
      cause: new Error("root"),
    });
    assert.equal(sessionError.name, "SessionError");
    assert.equal(sessionError.code, ErrorCodes.SESSION);
    assert.equal(sessionError.code, "NEXUS_SESSION");
    assert.ok(sessionError instanceof NexusError);
    assert.equal(sessionError.toJSON().code, "NEXUS_SESSION");

    const providerError = new ProviderError("provider failure", {
      details: { category: "timeout" },
      cause: new Error("root"),
    });
    assert.equal(providerError.name, "ProviderError");
    assert.equal(providerError.code, ErrorCodes.PROVIDER);
    assert.equal(providerError.code, "NEXUS_PROVIDER");
    assert.ok(providerError instanceof NexusError);
    assert.equal(providerError.toJSON().code, "NEXUS_PROVIDER");

    assert.notEqual(ErrorCodes.AGENT, ErrorCodes.SESSION);
    assert.notEqual(ErrorCodes.AGENT, ErrorCodes.PROVIDER);
    assert.notEqual(ErrorCodes.SESSION, ErrorCodes.PROVIDER);
  });

  it("keeps reserved agent/session event names unique, namespaced and collision-free with core provider events", () => {
    const agentValues = Object.values(AgentEventTypes);
    const sessionValues = Object.values(SessionEventTypes);
    const coreValues = Object.values(CoreEventTypes);

    assert.equal(new Set(agentValues).size, agentValues.length, "AgentEventTypes values must be unique");
    assert.equal(new Set(sessionValues).size, sessionValues.length, "SessionEventTypes values must be unique");
    for (const value of agentValues) {
      assert.match(value, /^nexus\.agent\./);
    }
    for (const value of sessionValues) {
      assert.match(value, /^nexus\.session\./);
    }
    const allDomainEvents = [...agentValues, ...sessionValues];
    assert.equal(new Set(allDomainEvents).size, allDomainEvents.length, "domain event names must not collide");
    for (const value of allDomainEvents) {
      assert.ok(!coreValues.includes(value as never), "domain event " + value + " must not collide with a CoreEventType");
    }

    assert.deepEqual(agentValues.sort(), [
      "nexus.agent.run.cancelled",
      "nexus.agent.run.failed",
      "nexus.agent.run.started",
      "nexus.agent.run.succeeded",
    ]);
    assert.deepEqual(sessionValues.sort(), [
      "nexus.session.archived",
      "nexus.session.checkpoint.saved",
      "nexus.session.created",
      "nexus.session.message.appended",
      "nexus.session.resumed",
    ]);

    // Provider registry events stay in the nexus.core.provider.* namespace.
    assert.equal(CoreEventTypes.ProviderRegistered, "nexus.core.provider.registered");
    assert.equal(CoreEventTypes.ProviderCreated, "nexus.core.provider.created");
    const providerEvents = [CoreEventTypes.ProviderRegistered, CoreEventTypes.ProviderCreated];
    for (const value of providerEvents) {
      assert.match(value, /^nexus\.core\.provider\./);
    }
    assert.equal(new Set(coreValues).size, coreValues.length, "core event types must stay unique");
  });

  it("keeps state/status constants complete and unique", () => {
    assert.deepEqual([...AgentStates], ["created", "running", "succeeded", "failed", "cancelled"]);
    assert.deepEqual([...SessionStatuses], ["active", "archived", "deleted"]);
    assert.equal(new Set(AgentStates).size, AgentStates.length);
    assert.equal(new Set(SessionStatuses).size, SessionStatuses.length);
  });
});

describe("Wave 02-A CI and typecheck coverage of root tests", () => {
  it("scripts/test.mjs collects tests/**/*.test.ts", async () => {
    const source = await readSource("scripts/test.mjs");
    const lines = source.split(/\r?\n/);
    const testsDirLine = lines.findIndex((line) => line.includes('collectTests(join(root, "tests"), files)')) + 1;
    assert.ok(testsDirLine > 0, "scripts/test.mjs must collect the root tests/ directory");
    const testSuffixLine = lines.findIndex((line) => line.includes('endsWith(".test.ts")')) + 1;
    assert.ok(testSuffixLine > 0, "scripts/test.mjs must match *.test.ts files");
  });

  it("tsconfig.tests.json includes tests/**/*.ts and packages/*/test/**/*.ts", async () => {
    const config = JSON.parse(await readSource("tsconfig.tests.json")) as { include?: string[] };
    assert.ok(Array.isArray(config.include), "tsconfig.tests.json must declare include");
    assert.ok(
      config.include.includes("tests/**/*.ts"),
      "tsconfig.tests.json include must contain tests/**/*.ts so root suites are typechecked",
    );
    assert.ok(
      config.include.includes("packages/*/test/**/*.ts"),
      "tsconfig.tests.json include must contain packages/*/test/**/*.ts",
    );
  });

  it("CI workflow runs npm run verify", async () => {
    const source = await readSource(".github/workflows/ci.yml");
    assert.match(source, /npm run verify/, "CI must gate on npm run verify");
  });
});
