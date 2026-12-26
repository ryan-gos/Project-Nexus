import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import {
  CONTRACT_VERSION,
  ConfigError,
  ConflictError,
  ContractError,
  ContractRegistry,
  CoreEventTypes,
  DatabaseError,
  DefaultCompatibilityMatrix,
  DependencyError,
  ErrorCodes,
  FinishReasons,
  LifecycleError,
  MigrationError,
  ModuleError,
  NEXUS_VERSION,
  NexusError,
  NotFoundError,
  ProviderError,
  ProviderHealthStatuses,
  SessionRoles,
  ValidationError,
  WorkspaceError,
  assertContractCompatible,
  evaluateCompatibility,
  eventMatches,
  findCompatibility,
  isSemVer,
  isSupportedVersion,
  type NexusEvent,
  type ProviderAdapter,
} from "@nexus/contracts";
import { EventBus, NexusKernel } from "@nexus/core";
import { createLogger } from "@nexus/infrastructure";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

async function contractSource(file: string): Promise<string> {
  return await readFile(join(repoRoot, "packages", "contracts", "src", file), "utf8");
}

function silentLogger() {
  return createLogger({ level: "fatal", sinks: [() => undefined] });
}

interface SourceImport {
  specifier: string;
  typeOnly: boolean;
  line: number;
}

/** Extracts static import/export-from edges using only the module specifier and type-only flag. */
function extractSourceImports(source: string): SourceImport[] {
  const lines = source.split(/\r?\n/);
  const imports: SourceImport[] = [];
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
    if (specifier !== undefined) {
      const typeOnly = /^(?:import|export)\s+type\b/.test(buffer);
      imports.push({ specifier, typeOnly, line: startLine });
      buffer = "";
    }
  }
  assert.equal(buffer, "", "unterminated import statement in contract source");
  return imports;
}

const DOMAIN_MODULES = new Set(["provider", "agent", "session"]);

function relativeModule(specifier: string): string | undefined {
  const match = /^\.\/([a-z0-9-]+)\.js$/.exec(specifier);
  return match !== null ? match[1] : undefined;
}

interface MemberExpectation {
  name: string;
  optional: boolean;
  kind: "property" | "method";
}

function extractInterfaceBody(source: string, name: string): string {
  const marker = "export interface " + name;
  const start = source.indexOf(marker);
  assert.notEqual(start, -1, "interface " + name + " must be exported");
  const open = source.indexOf("{", start);
  assert.notEqual(open, -1, "interface " + name + " must have a body");
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    const char = source[index];
    if (char === "{") {
      depth += 1;
    } else if (char === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(open + 1, index);
    }
  }
  throw new Error("unterminated interface " + name);
}

function parseInterfaceMembers(source: string, name: string): Map<string, MemberExpectation> {
  const body = extractInterfaceBody(source, name);
  const members = new Map<string, MemberExpectation>();
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("*") || line.startsWith("/*") || line.startsWith("//")) continue;
    const methodMatch = /^(?:readonly\s+)?([A-Za-z_$][\w$]*)(\?)?(?:<[^>]*>)?\s*\(/.exec(line);
    if (methodMatch !== null) {
      const memberName = methodMatch[1] ?? "";
      members.set(memberName, { name: memberName, optional: methodMatch[2] === "?", kind: "method" });
      continue;
    }
    const propertyMatch = /^(?:readonly\s+)?([A-Za-z_$][\w$]*)(\?)?\s*:\s*.+;$/.exec(line);
    if (propertyMatch !== null) {
      const memberName = propertyMatch[1] ?? "";
      members.set(memberName, { name: memberName, optional: propertyMatch[2] === "?", kind: "property" });
      continue;
    }
  }
  return members;
}

function assertBaselineMembers(
  file: string,
  source: string,
  expectations: Record<string, MemberExpectation[]>,
): void {
  for (const [interfaceName, expectedMembers] of Object.entries(expectations)) {
    const actual = parseInterfaceMembers(source, interfaceName);
    assert.ok(actual.size > 0, file + ": interface " + interfaceName + " must declare members");
    for (const expected of expectedMembers) {
      const member = actual.get(expected.name);
      assert.ok(
        member !== undefined,
        file + ": " + interfaceName + "." + expected.name + " is a Wave 01 baseline member and must not be removed or renamed",
      );
      assert.equal(
        member.optional,
        expected.optional,
        file + ": " + interfaceName + "." + expected.name + " optionality must not change without a major bump",
      );
      assert.equal(
        member.kind,
        expected.kind,
        file + ": " + interfaceName + "." + expected.name + " must stay a " + expected.kind,
      );
    }
  }
}

const property = (name: string, optional = false): MemberExpectation => ({ name, optional, kind: "property" });
const method = (name: string, optional = false): MemberExpectation => ({ name, optional, kind: "method" });

const providerExpectations: Record<string, MemberExpectation[]> = {
  CapabilityDescriptor: [property("id"), property("version"), property("optional", true)],
  CapabilityRegistry: [property("capabilities"), method("supports"), method("require")],
  ProviderDeprecation: [property("since"), property("sunsetDate", true), property("message", true)],
  ProviderDescriptor: [
    property("id"),
    property("name"),
    property("version"),
    property("contractVersion"),
    property("capabilities"),
    property("deprecated", true),
  ],
  ProviderHealth: [property("status"), property("checkedAt"), property("message", true)],
  ProviderContext: [property("providerId"), property("logger"), property("config"), property("events")],
  ProviderAdapter: [property("descriptor"), method("healthCheck", true), method("dispose", true)],
  ProviderFactory: [property("providerId"), method("create")],
};

const agentExpectations: Record<string, MemberExpectation[]> = {
  AgentDescriptor: [
    property("id"),
    property("name"),
    property("version"),
    property("description", true),
    property("capabilities"),
  ],
  TokenUsage: [property("inputTokens", true), property("outputTokens", true), property("totalTokens", true)],
  AgentRequest: [property("input"), property("sessionId", true), property("variables", true), property("options", true)],
  AgentResponse: [
    property("output"),
    property("sessionId", true),
    property("finishReason"),
    property("usage", true),
    property("metadata", true),
  ],
  AgentRunOptions: [property("signal", true), property("timeoutMs", true)],
  AgentAdapter: [property("descriptor"), method("run"), method("dispose", true)],
  AgentContext: [property("agentId"), property("logger"), property("provider", true)],
  AgentFactory: [property("agentId"), method("create")],
};

const sessionExpectations: Record<string, MemberExpectation[]> = {
  SessionDescriptor: [
    property("id"),
    property("title", true),
    property("agentId", true),
    property("providerId", true),
    property("createdAt"),
    property("updatedAt"),
    property("metadata"),
  ],
  SessionMessage: [
    property("id"),
    property("sessionId"),
    property("role"),
    property("content"),
    property("createdAt"),
    property("metadata", true),
  ],
  CreateSessionInput: [
    property("id", true),
    property("title", true),
    property("agentId", true),
    property("providerId", true),
    property("metadata", true),
  ],
  AppendMessageInput: [property("role"), property("content"), property("metadata", true)],
  SessionStore: [
    method("create"),
    method("get"),
    method("list"),
    method("appendMessage"),
    method("messages"),
    method("delete"),
  ],
};

const CORE_EVENT_TYPE_VALUES: Record<string, string> = {
  KernelInitializing: "nexus.core.kernel.initializing",
  KernelInitialized: "nexus.core.kernel.initialized",
  KernelStarting: "nexus.core.kernel.starting",
  KernelStarted: "nexus.core.kernel.started",
  KernelStopping: "nexus.core.kernel.stopping",
  KernelStopped: "nexus.core.kernel.stopped",
  KernelFailed: "nexus.core.kernel.failed",
  ModuleRegistered: "nexus.core.module.registered",
  ModuleInitialized: "nexus.core.module.initialized",
  ModuleStarted: "nexus.core.module.started",
  ModuleStopping: "nexus.core.module.stopping",
  ModuleStopped: "nexus.core.module.stopped",
  ModuleFailed: "nexus.core.module.failed",
  ProviderRegistered: "nexus.core.provider.registered",
  ProviderCreated: "nexus.core.provider.created",
  WorkspaceCreated: "nexus.core.workspace.created",
  WorkspaceOpened: "nexus.core.workspace.opened",
};

describe("Wave 01.1 contract invariants", () => {
  it("keeps CONTRACT_VERSION and ContractRegistry aligned with the compatibility matrix", () => {
    assert.equal(NEXUS_VERSION, "0.1.0");
    assert.equal(CONTRACT_VERSION, "1.0.0");
    assert.equal(isSemVer(CONTRACT_VERSION), true);
    assert.equal(CONTRACT_VERSION, ContractRegistry.core);

    const requiredRegistryEntries: Record<string, string> = {
      core: "1.0.0",
      events: "1.0.0",
      config: "1.0.0",
      module: "1.0.0",
      provider: "1.1.0",
      agent: "1.1.0",
      session: "1.1.0",
      workspace: "1.0.0",
    };
    for (const [name, version] of Object.entries(requiredRegistryEntries)) {
      assert.equal(
        (ContractRegistry as Record<string, string>)[name],
        version,
        "ContractRegistry." + name + " must match the approved contract version",
      );
    }

    for (const [name, version] of Object.entries(ContractRegistry) as Array<[string, string]>) {
      assert.equal(isSemVer(version), true, "ContractRegistry." + name + " must be SemVer");
      const entries = DefaultCompatibilityMatrix.entries.filter(
        (entry) => entry.contract === name && entry.version === version,
      );
      assert.equal(entries.length, 1, "matrix must have exactly one entry for " + name + "@" + version);
      const entry = entries[0];
      assert.ok(entry !== undefined);
      assert.ok(entry.status === "supported" || entry.status === "deprecated");
      assert.equal(entry.status, "supported", "baseline " + name + "@" + version + " must be supported");
      assert.equal(findCompatibility(DefaultCompatibilityMatrix, name, version), entry);
      assert.equal(isSupportedVersion(DefaultCompatibilityMatrix, name, version), true);
    }

    const matrixKeys = DefaultCompatibilityMatrix.entries.map(
      (entry) => entry.contract + "@" + entry.version,
    );
    assert.equal(new Set(matrixKeys).size, matrixKeys.length, "matrix entries must be unique");
    for (const entry of DefaultCompatibilityMatrix.entries) {
      assert.equal(isSemVer(entry.version), true);
      assert.ok(entry.status === "supported" || entry.status === "deprecated" || entry.status === "removed");
    }

    assert.deepEqual(evaluateCompatibility("1.0.0", "1.1.0"), {
      compatible: true,
      reason: "ok",
      requiredVersion: "1.0.0",
      providedVersion: "1.1.0",
    });
    assert.equal(evaluateCompatibility("1.0.0", "2.0.0").reason, "major-mismatch");
    assert.equal(evaluateCompatibility("1.0.0", "0.9.0").reason, "major-mismatch");
    assert.equal(evaluateCompatibility("1.2.0", "1.1.0").reason, "consumer-ahead");
    assert.equal(evaluateCompatibility("1.0", "1.0.0").reason, "invalid-version");
    assert.doesNotThrow(() => assertContractCompatible("provider", "1.0.0", "1.4.0"));
    assert.throws(
      () => assertContractCompatible("provider:test", "1.0.0", "2.0.0"),
      (error: unknown) => {
        if (!(error instanceof ContractError)) return false;
        assert.equal(error.code, ErrorCodes.CONTRACT);
        assert.equal(error.details?.contract, "provider:test");
        assert.equal(error.details?.reason, "major-mismatch");
        assert.equal(error.details?.compatible, false);
        assert.equal(error.details?.requiredVersion, "1.0.0");
        assert.equal(error.details?.providedVersion, "2.0.0");
        return true;
      },
    );
  });

  it("keeps error codes unique and subclasses consistent with NexusError", () => {
    const codeValues = Object.values(ErrorCodes);
    assert.equal(new Set(codeValues).size, codeValues.length, "error codes must be unique");
    for (const value of codeValues) {
      assert.match(value, /^NEXUS_[A-Z_]+$/);
    }
    assert.equal(ErrorCodes.PROVIDER, "NEXUS_PROVIDER");
    assert.equal(ErrorCodes.AGENT, "NEXUS_AGENT");
    assert.equal(ErrorCodes.SESSION, "NEXUS_SESSION");
    assert.equal(ErrorCodes.CONTRACT, "NEXUS_CONTRACT");

    const subclasses: Array<[string, new (message: string, options?: { details?: Record<string, unknown>; retryable?: boolean }) => NexusError, string]> = [
      ["ValidationError", ValidationError, ErrorCodes.VALIDATION],
      ["NotFoundError", NotFoundError, ErrorCodes.NOT_FOUND],
      ["ConflictError", ConflictError, ErrorCodes.CONFLICT],
      ["LifecycleError", LifecycleError, ErrorCodes.LIFECYCLE],
      ["ConfigError", ConfigError, ErrorCodes.CONFIG],
      ["ModuleError", ModuleError, ErrorCodes.MODULE],
      ["ProviderError", ProviderError, ErrorCodes.PROVIDER],
      ["WorkspaceError", WorkspaceError, ErrorCodes.WORKSPACE],
      ["DatabaseError", DatabaseError, ErrorCodes.DATABASE],
      ["MigrationError", MigrationError, ErrorCodes.MIGRATION],
      ["ContractError", ContractError, ErrorCodes.CONTRACT],
      ["DependencyError", DependencyError, ErrorCodes.DEPENDENCY],
    ];
    const declaredCodes = new Set<string>(codeValues);
    for (const [name, ErrorClass, code] of subclasses) {
      assert.equal(declaredCodes.has(code), true, name + " code must be listed in ErrorCodes");
      const error = new ErrorClass("failure", { details: { key: "value" }, retryable: true });
      assert.ok(error instanceof NexusError, name + " must extend NexusError");
      assert.equal(error.name, name);
      assert.equal(error.code, code);
      assert.equal(error.retryable, true);
      assert.deepEqual(error.details, { key: "value" });
      const serialized = error.toJSON();
      assert.equal(serialized.name, name);
      assert.equal(serialized.code, code);
    }

    const providerError = new ProviderError("provider failed", {
      details: { providerId: "acme", category: "rate-limit" },
      retryable: true,
      cause: new Error("socket closed"),
    });
    assert.equal(providerError.code, "NEXUS_PROVIDER");
    assert.equal(providerError.cause instanceof Error, true);
    assert.equal(providerError.toJSON().cause?.message, "socket closed");

    // NEXUS_AGENT and NEXUS_SESSION are reserved codes in Wave 01; they must stay usable via
    // NexusError until dedicated additive subclasses (AgentError/SessionError) land in Wave 02.
    for (const [label, code] of [["AGENT", ErrorCodes.AGENT], ["SESSION", ErrorCodes.SESSION]] as Array<[string, string]>) {
      const cause = new Error("root cause");
      const error = new NexusError(label + " failure", {
        code: code as (typeof ErrorCodes)[keyof typeof ErrorCodes],
        details: { category: "cancelled" },
        retryable: true,
        cause,
      });
      assert.equal(error.code, code);
      assert.equal(error.retryable, true);
      assert.deepEqual(error.details, { category: "cancelled" });
      assert.equal(error.cause, cause);
      const serialized = error.toJSON();
      assert.equal(serialized.code, code);
      assert.equal(serialized.cause?.code, ErrorCodes.UNKNOWN);
      assert.equal(serialized.cause?.message, "root cause");
    }
  });

  it("keeps core event types, pattern semantics and the event envelope stable", async () => {
    for (const [key, expectedValue] of Object.entries(CORE_EVENT_TYPE_VALUES)) {
      assert.equal(
        (CoreEventTypes as Record<string, string>)[key],
        expectedValue,
        "CoreEventTypes." + key + " must stay stable",
      );
    }
    const eventValues = Object.values(CoreEventTypes);
    assert.equal(new Set(eventValues).size, eventValues.length, "core event types must be unique");
    for (const value of eventValues) {
      assert.match(value, /^nexus\.core\.[a-z]+(\.[a-z]+)+$/);
    }

    assert.equal(eventMatches("a.b.c", "a.b.c"), true);
    assert.equal(eventMatches("a.b.c", "a.b.d"), false);
    assert.equal(eventMatches("a.b.*", "a.b.c"), true);
    assert.equal(eventMatches("a.b.*", "a.b"), false);
    assert.equal(eventMatches("a.b.*", "a.b.c.d"), false);
    assert.equal(eventMatches("a.*.c", "a.b.c"), true);
    assert.equal(eventMatches("a.*.c", "a.b.d"), false);
    assert.equal(eventMatches("a.b.**", "a.b"), true);
    assert.equal(eventMatches("a.b.**", "a.b.c.d"), true);
    assert.equal(eventMatches("a.b.**", "a.c"), false);
    assert.equal(eventMatches("*", "anything.at.all"), true);
    assert.equal(eventMatches("**", "anything.at.all"), true);

    const bus = new EventBus();
    const received: NexusEvent[] = [];
    bus.on("nexus.core.**", (event: NexusEvent) => {
      received.push(event);
    });
    const payload = { hello: "world" };
    const event = await bus.emit(CoreEventTypes.KernelStarted, payload, {
      source: "test.source",
      correlationId: "corr-1",
      causationId: "cause-1",
    });
    assert.deepEqual(Object.keys(event).sort(), [
      "causationId",
      "contractVersion",
      "correlationId",
      "id",
      "payload",
      "source",
      "timestamp",
      "type",
    ]);
    assert.equal(event.type, "nexus.core.kernel.started");
    assert.equal(event.source, "test.source");
    assert.equal(event.contractVersion, CONTRACT_VERSION);
    assert.equal(event.payload, payload);
    assert.equal(event.correlationId, "corr-1");
    assert.equal(event.causationId, "cause-1");
    assert.match(event.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    assert.match(event.timestamp, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    assert.equal(received.length, 1);
    assert.equal(received[0], event);

    const plain = await bus.emit("test.plain", { value: 1 });
    assert.equal(plain.source, "nexus.core");
    assert.equal(plain.contractVersion, CONTRACT_VERSION);
    assert.equal("correlationId" in plain, false);
    assert.equal("causationId" in plain, false);
  });

  it("enforces the provider contract-version gate: current contracts pass, newer requirements and incompatible majors fail", async () => {
    const kernel = new NexusKernel({ logger: silentLogger(), configOptions: { env: {} } });
    const eventTypes: string[] = [];
    kernel.events.on("nexus.core.provider.**", (event: NexusEvent) => {
      eventTypes.push(event.type);
    });

    const adapterWithContract = (id: string, contractVersion: string, onDispose?: () => void): ProviderAdapter => ({
      descriptor: {
        id: id,
        name: "Gate Provider",
        version: "1.0.0",
        contractVersion: contractVersion as ProviderAdapter["descriptor"]["contractVersion"],
        capabilities: [{ id: "chat.completion", version: "1.0.0" }],
      },
      dispose() {
        if (onDispose !== undefined) onDispose();
      },
    });

    kernel.providers.register({
      providerId: "provider-base",
      create: () => adapterWithContract("provider-base", "1.0.0"),
    });
    kernel.providers.register({
      providerId: "provider-minor",
      create: () => adapterWithContract("provider-minor", "1.1.0"),
    });
    let majorDisposed = 0;
    kernel.providers.register({
      providerId: "provider-major",
      create: () =>
        adapterWithContract("provider-major", "2.0.0", () => {
          majorDisposed += 1;
        }),
    });
    kernel.providers.register({
      providerId: "provider-zero",
      create: () => adapterWithContract("provider-zero", "0.9.0"),
    });
    kernel.providers.register({
      providerId: "provider-ahead",
      create: () => adapterWithContract("provider-ahead", "1.2.0"),
    });
    kernel.providers.register({
      providerId: "provider-invalid",
      create: () => adapterWithContract("provider-invalid", "1.0"),
    });

    const base = await kernel.providers.create("provider-base");
    assert.equal(base.descriptor.contractVersion, "1.0.0");
    // Wave 02-A (D1 resolution): the provider gate checks the domain contract version
    // (ContractRegistry.provider = 1.1.0) through assertDomainContractCompatible("provider", ...),
    // so both the 1.0.0 baseline and the additive 1.1.0 minor are accepted.
    const minor = await kernel.providers.create("provider-minor");
    assert.equal(minor.descriptor.contractVersion, "1.1.0");

    await assert.rejects(
      () => kernel.providers.create("provider-major"),
      (error: unknown) => {
        if (!(error instanceof ContractError)) return false;
        assert.equal(error.code, ErrorCodes.CONTRACT);
        assert.equal(error.details?.domain, "provider");
        assert.equal(error.details?.reason, "major-mismatch");
        assert.equal(error.details?.compatible, false);
        assert.equal(error.details?.providedVersion, "2.0.0");
        assert.equal(error.details?.hostVersion, "1.1.0");
        assert.equal(error.details?.minSupportedVersion, "1.0.0");
        assert.match(error.message, /provider/);
        assert.match(error.message, /2\.0\.0/);
        assert.match(error.message, /1\.1\.0/);
        assert.match(error.message, /major-mismatch/);
        return true;
      },
    );
    assert.equal(majorDisposed, 1, "a rejected adapter must be disposed");

    await assert.rejects(
      () => kernel.providers.create("provider-zero"),
      (error: unknown) =>
        error instanceof ContractError &&
        error.details?.domain === "provider" &&
        error.details?.reason === "provider-behind",
    );
    await assert.rejects(
      () => kernel.providers.create("provider-ahead"),
      (error: unknown) =>
        error instanceof ContractError &&
        error.details?.domain === "provider" &&
        error.details?.reason === "consumer-ahead",
    );
    await assert.rejects(
      () => kernel.providers.create("provider-invalid"),
      (error: unknown) => error instanceof ContractError && error.details?.reason === "invalid-version",
    );

    assert.equal(
      eventTypes.filter((type) => type === CoreEventTypes.ProviderCreated).length,
      2,
      "ProviderCreated must be emitted only for accepted adapters",
    );
    assert.equal(
      eventTypes.filter((type) => type === CoreEventTypes.ProviderRegistered).length,
      6,
    );
  });

  it("keeps provider, agent and session string-union surfaces stable", () => {
    assert.deepEqual([...FinishReasons], ["stop", "length", "cancelled", "content_filter", "error", "unknown"]);
    assert.deepEqual([...ProviderHealthStatuses], ["healthy", "degraded", "unavailable"]);
    assert.deepEqual([...SessionRoles], ["system", "user", "assistant", "tool"]);
    for (const union of [FinishReasons, ProviderHealthStatuses, SessionRoles]) {
      const values = [...union];
      assert.equal(new Set(values).size, values.length, "union values must be unique");
    }
    const provider = new ProviderError("missing capability");
    assert.equal(provider.name, "ProviderError");
    assert.equal(provider.code, "NEXUS_PROVIDER");
  });

  it("keeps provider, agent and session contract surfaces additive against the Wave 01 baseline", async () => {
    assertBaselineMembers("provider.ts", await contractSource("provider.ts"), providerExpectations);
    assertBaselineMembers("agent.ts", await contractSource("agent.ts"), agentExpectations);
    assertBaselineMembers("session.ts", await contractSource("session.ts"), sessionExpectations);
  });

  it("keeps provider, agent and session contract imports acyclic and direction-safe", async () => {
    const sources: Record<string, string> = {
      provider: await contractSource("provider.ts"),
      agent: await contractSource("agent.ts"),
      session: await contractSource("session.ts"),
    };
    const edges: Record<string, SourceImport[]> = {};
    for (const [domain, source] of Object.entries(sources)) {
      const imports = extractSourceImports(source);
      edges[domain] = imports;
      for (const entry of imports) {
        assert.ok(
          entry.specifier.startsWith("./") && entry.specifier.endsWith(".js"),
          domain + ".ts:" + entry.line + " must import sibling contract modules with a .js extension, found " + entry.specifier,
        );
        assert.ok(
          relativeModule(entry.specifier) !== undefined,
          domain + ".ts:" + entry.line + " must use a flat sibling import, found " + entry.specifier,
        );
      }
    }

    const providerEdges = edges.provider ?? [];
    const agentEdges = edges.agent ?? [];
    const sessionEdges = edges.session ?? [];

    for (const entry of providerEdges) {
      const target = relativeModule(entry.specifier) ?? "";
      assert.ok(
        target !== "agent" && target !== "session" && target !== "provider",
        "provider.ts:" + entry.line + " must depend only on shared primitives, found domain module " + target,
      );
    }
    for (const entry of sessionEdges) {
      const target = relativeModule(entry.specifier) ?? "";
      assert.ok(
        target !== "provider" && target !== "agent" && target !== "session",
        "session.ts:" + entry.line + " must not import domain module " + target,
      );
    }
    for (const entry of agentEdges) {
      const target = relativeModule(entry.specifier) ?? "";
      assert.notEqual(target, "agent", "agent.ts:" + entry.line + " must not self-import");
      if (target === "provider" || target === "session") {
        assert.equal(
          entry.typeOnly,
          true,
          "agent.ts:" + entry.line + " must import " + target + " with type-only syntax",
        );
      }
    }
    assert.ok(
      agentEdges.some((entry) => relativeModule(entry.specifier) === "provider" && entry.typeOnly),
      "agent.ts must keep its type-only edge to provider",
    );
    assert.ok(
      sessionEdges.length === 0 || sessionEdges.every((entry) => !DOMAIN_MODULES.has(relativeModule(entry.specifier) ?? "")),
      "session.ts currently imports no modules and may later import shared primitives only",
    );

    const graph: Record<string, string[]> = {};
    for (const domain of Object.keys(sources)) {
      const targets = new Set<string>();
      for (const entry of edges[domain] ?? []) {
        const target = relativeModule(entry.specifier) ?? "";
        if (DOMAIN_MODULES.has(target)) targets.add(target);
      }
      graph[domain] = [...targets];
    }
    const visiting = new Set<string>();
    const visited = new Set<string>();
    const hasCycle = (node: string): boolean => {
      if (visiting.has(node)) return true;
      if (visited.has(node)) return false;
      visiting.add(node);
      for (const next of graph[node] ?? []) {
        if (hasCycle(next)) return true;
      }
      visiting.delete(node);
      visited.add(node);
      return false;
    };
    for (const domain of Object.keys(graph)) {
      assert.equal(hasCycle(domain), false, "domain contract import cycle detected at " + domain);
    }
  });
});
