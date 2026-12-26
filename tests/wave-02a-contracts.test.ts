import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AgentError,
  ContractError,
  ContractRegistry,
  DefaultCompatibilityMatrix,
  DomainContractRegistry,
  ErrorCodes,
  ProviderError,
  SessionError,
  assertDomainContractCompatible,
  evaluateDomainCompatibility,
  type AgentAdapter,
  type AgentDescriptor,
  type AgentRequest,
  type AgentResponse,
  type AgentState,
  type DomainCompatibilityReason,
  type DomainContractName,
  type EventPublisher,
  type Logger,
  type ProviderAdapter,
  type ProviderRequest,
  type ProviderResponse,
  type ReadonlyConfig,
  type SessionCheckpoint,
  type SessionStatus,
} from "@nexus/contracts";
import {
  AgentStateMachine,
  InMemorySessionStore,
  ProviderRegistry,
  SessionStateMachine,
  assertAgentTransition,
  assertSessionTransition,
  collectProviderStream,
  createAgentRun,
  invokeProvider,
  validateProviderRequest,
} from "@nexus/core";

// ---------------------------------------------------------------------------
// Minimal dependency stubs (public contract types only; no @nexus/infrastructure)
// ---------------------------------------------------------------------------

function silentLogger(): Logger {
  const logger: Logger = {
    level: "fatal",
    child: () => logger,
    trace: () => undefined,
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    fatal: () => undefined,
  };
  return logger;
}

function stubConfig(): ReadonlyConfig {
  return {
    get: <T = unknown>() => undefined as T | undefined,
    require: <T = unknown>() => {
      throw new Error("stub config has no values");
    },
    has: () => false,
    snapshot: () => ({
      schemaVersion: "1.0.0",
      loadedAt: "2026-01-01T00:00:00.000Z",
      sources: [],
      values: {},
    }),
  };
}

function createEvents(): { events: EventPublisher; types: string[] } {
  const types: string[] = [];
  const events: EventPublisher = {
    async emit(type, payload) {
      types.push(type);
      return {
        id: "00000000-0000-4000-8000-000000000000",
        type,
        source: "test",
        timestamp: "2026-01-01T00:00:00.000Z",
        contractVersion: "1.0.0",
        payload,
      };
    },
  };
  return { events, types };
}

function createRegistry(): { registry: ProviderRegistry; types: string[] } {
  const { events, types } = createEvents();
  const registry = new ProviderRegistry({ logger: silentLogger(), config: stubConfig(), events });
  return { registry, types };
}

function adapterWithContract(
  id: string,
  contractVersion: string,
  hooks: { onDispose?: () => void } = {},
): ProviderAdapter {
  return {
    descriptor: {
      id,
      name: "QA Provider",
      version: "1.0.0",
      contractVersion: contractVersion as ProviderAdapter["descriptor"]["contractVersion"],
      capabilities: [{ id: "chat.completion", version: "1.0.0" }],
    },
    dispose() {
      hooks.onDispose?.();
    },
  };
}

function isInvalidRequest(error: unknown, expectedPath?: string): boolean {
  if (!(error instanceof ProviderError)) return false;
  assert.equal(error.code, ErrorCodes.PROVIDER);
  assert.equal(error.details?.category, "invalid-request");
  const issues = error.details?.issues;
  assert.ok(Array.isArray(issues) && issues.length > 0, "invalid-request must include details.issues");
  if (expectedPath !== undefined) {
    assert.ok(
      issues.some((issue) => (issue as { path?: string }).path === expectedPath),
      "expected an issue for path " + expectedPath + ", got " + JSON.stringify(issues),
    );
  }
  return true;
}

// ===========================================================================
// A1 — Domain contract registry and provider gate
// ===========================================================================

const DOMAINS: readonly DomainContractName[] = ["provider", "agent", "session"];

describe("Wave 02-A A1: domain contract registry and gate", () => {
  it("ships 1.1.0 for provider/agent/session with supported 1.0.0 and 1.1.0 matrix entries", () => {
    for (const domain of DOMAINS) {
      assert.equal(ContractRegistry[domain], "1.1.0", "ContractRegistry." + domain + " must be 1.1.0");
      for (const version of ["1.0.0", "1.1.0"]) {
        const entries = DefaultCompatibilityMatrix.entries.filter(
          (entry) => entry.contract === domain && entry.version === version,
        );
        assert.equal(entries.length, 1, "expected one matrix entry for " + domain + "@" + version);
        assert.equal(entries[0]?.status, "supported", domain + "@" + version + " must be supported");
      }
    }
    // Other contracts and the global contract version stay 1.0.0.
    assert.equal(ContractRegistry.core, "1.0.0");
    for (const name of ["events", "config", "module", "workspace"] as const) {
      assert.equal(ContractRegistry[name], "1.0.0");
    }
  });

  it("accepts supported 1.0.0 and 1.1.0 domain versions via evaluate and assert", () => {
    for (const domain of DOMAINS) {
      for (const version of ["1.0.0", "1.1.0"]) {
        assert.deepEqual(evaluateDomainCompatibility(domain, version), {
          compatible: true,
          reason: "ok",
          providedVersion: version,
          hostVersion: "1.1.0",
          minSupportedVersion: "1.0.0",
        });
        assert.doesNotThrow(() => assertDomainContractCompatible(domain, version));
      }
    }
  });

  it("rejects incompatible versions with the exact documented reasons across all three domains", () => {
    const cases: Array<[string, DomainCompatibilityReason]> = [
      ["1.2.0", "consumer-ahead"],
      ["0.9.0", "provider-behind"],
      ["2.0.0", "major-mismatch"],
      ["1.0.5", "unsupported"],
      ["", "invalid-version"],
      ["abc", "invalid-version"],
    ];
    for (const domain of DOMAINS) {
      for (const [provided, reason] of cases) {
        assert.deepEqual(
          evaluateDomainCompatibility(domain, provided),
          {
            compatible: false,
            reason,
            providedVersion: provided,
            hostVersion: "1.1.0",
            minSupportedVersion: "1.0.0",
          },
          domain + "@" + JSON.stringify(provided) + " must be rejected as " + reason,
        );
        assert.throws(
          () => assertDomainContractCompatible(domain, provided),
          (error: unknown) => {
            if (!(error instanceof ContractError)) return false;
            assert.equal(error.code, ErrorCodes.CONTRACT);
            assert.deepEqual(error.details, {
              domain,
              compatible: false,
              reason,
              providedVersion: provided,
              hostVersion: "1.1.0",
              minSupportedVersion: "1.0.0",
            });
            assert.match(error.message, new RegExp(reason));
            return true;
          },
          domain + "@" + JSON.stringify(provided) + " must throw ContractError(" + reason + ")",
        );
      }
    }
  });

  it("evaluates provider, agent and session independently", () => {
    // Agent/session ahead-of-host rejections must not disturb the provider gate.
    assert.equal(evaluateDomainCompatibility("agent", "1.2.0").reason, "consumer-ahead");
    assert.equal(evaluateDomainCompatibility("session", "1.2.0").reason, "consumer-ahead");
    assert.equal(evaluateDomainCompatibility("provider", "1.0.0").reason, "ok");
    assert.equal(evaluateDomainCompatibility("provider", "1.1.0").reason, "ok");
    // Agent/session 1.0.0/1.1.0 remain accepted independently too.
    for (const domain of ["agent", "session"] as const) {
      assert.equal(evaluateDomainCompatibility(domain, "1.0.0").reason, "ok");
      assert.equal(evaluateDomainCompatibility(domain, "1.1.0").reason, "ok");
    }
  });

  it("rejects duplicate domain@version registration with ContractError without mutating defaults", () => {
    const fresh = new DomainContractRegistry();
    assert.throws(
      () => fresh.register("provider", "1.1.0"),
      (error: unknown) =>
        error instanceof ContractError &&
        error.code === ErrorCodes.CONTRACT &&
        error.details?.domain === "provider" &&
        error.details?.version === "1.1.0",
    );
    for (const domain of DOMAINS) {
      assert.throws(() => fresh.register(domain, "1.0.0"), ContractError, "duplicate " + domain + "@1.0.0");
    }
    // Shared default evaluator stays untouched and still accepts 1.0.0 + 1.1.0.
    assert.equal(evaluateDomainCompatibility("provider", "1.0.0").reason, "ok");
    assert.equal(evaluateDomainCompatibility("provider", "1.1.0").reason, "ok");
    assert.equal(evaluateDomainCompatibility("provider", "1.2.0").reason, "consumer-ahead");
  });

  it("ProviderRegistry.create accepts 1.0.0/1.1.0 adapters and rejects 1.2.0/2.0.0 with details + dispose", async () => {
    const { registry, types } = createRegistry();
    const disposed: string[] = [];
    const accepted = ["provider-old", "provider-new"];
    const rejected: Array<[string, string, DomainCompatibilityReason]> = [
      ["provider-ahead", "1.2.0", "consumer-ahead"],
      ["provider-major", "2.0.0", "major-mismatch"],
    ];

    registry.register({
      providerId: "provider-old",
      create: () =>
        adapterWithContract("provider-old", "1.0.0", {
          onDispose: () => disposed.push("provider-old"),
        }),
    });
    registry.register({
      providerId: "provider-new",
      create: () =>
        adapterWithContract("provider-new", "1.1.0", {
          onDispose: () => disposed.push("provider-new"),
        }),
    });
    for (const [providerId, contractVersion] of rejected) {
      registry.register({
        providerId,
        create: () =>
          adapterWithContract(providerId, contractVersion, {
            onDispose: () => disposed.push(providerId),
          }),
      });
    }

    const oldAdapter = await registry.create("provider-old");
    assert.equal(oldAdapter.descriptor.contractVersion, "1.0.0");
    const newAdapter = await registry.create("provider-new");
    assert.equal(newAdapter.descriptor.contractVersion, "1.1.0");
    assert.deepEqual(disposed, [], "accepted adapters must not be disposed");

    for (const [providerId, contractVersion, reason] of rejected) {
      await assert.rejects(
        () => registry.create(providerId),
        (error: unknown) => {
          if (!(error instanceof ContractError)) return false;
          assert.equal(error.code, ErrorCodes.CONTRACT);
          assert.equal(error.name, "ContractError");
          assert.equal(error.details?.domain, "provider");
          assert.equal(error.details?.reason, reason);
          assert.equal(error.details?.compatible, false);
          assert.equal(error.details?.providedVersion, contractVersion);
          assert.equal(error.details?.hostVersion, "1.1.0");
          assert.equal(error.details?.minSupportedVersion, "1.0.0");
          return true;
        },
        providerId + "@" + contractVersion,
      );
    }
    assert.deepEqual(disposed, ["provider-ahead", "provider-major"], "each rejected adapter disposed once");

    assert.equal(
      types.filter((type) => type === "nexus.core.provider.created").length,
      accepted.length,
      "ProviderCreated only for accepted adapters",
    );
    assert.equal(
      types.filter((type) => type === "nexus.core.provider.registered").length,
      4,
    );
  });
});

// ===========================================================================
// A2 — Provider runtime skeleton
// ===========================================================================

const providerDescriptor = {
  id: "qa-acme",
  name: "QA Acme",
  version: "1.0.0",
  contractVersion: "1.1.0",
  capabilities: [{ id: "chat.completion", version: "1.0.0" }],
} as const;

const providerRequest: ProviderRequest = {
  model: { providerId: "qa-acme", modelId: "qa-model" },
  messages: [{ role: "user", content: "hello" }],
};

function providerAdapter(methods: Partial<ProviderAdapter> = {}): ProviderAdapter {
  return { descriptor: providerDescriptor, ...methods };
}

describe("Wave 02-A A2: provider runtime", () => {
  it("validateProviderRequest rejects missing model, empty messages, invalid role and empty tool name", () => {
    const cases: Array<[string, unknown, string]> = [
      ["missing model", { messages: providerRequest.messages }, "model"],
      ["empty messages", { model: providerRequest.model, messages: [] }, "messages"],
      ["invalid role", { model: providerRequest.model, messages: [{ role: "robot", content: "hi" }] }, "messages[0].role"],
      [
        "empty tool name",
        { model: providerRequest.model, messages: providerRequest.messages, tools: [{ name: "   " }] },
        "tools[0].name",
      ],
    ];
    for (const [label, request, path] of cases) {
      assert.throws(
        () => validateProviderRequest(request as ProviderRequest),
        (error: unknown) => isInvalidRequest(error, path),
        label,
      );
    }
  });

  it("invokeProvider returns the adapter response for a valid request", async () => {
    let calls = 0;
    let seenRequest: ProviderRequest | undefined;
    const expected: ProviderResponse = {
      content: "hello back",
      finishReason: "stop",
      usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 },
    };
    const adapter = providerAdapter({
      async invoke(request, options) {
        calls += 1;
        seenRequest = request;
        assert.equal(options?.signal instanceof AbortSignal, true);
        return expected;
      },
    });
    const response = await invokeProvider(adapter, providerRequest);
    assert.equal(calls, 1);
    assert.equal(seenRequest, providerRequest);
    assert.deepEqual(response, expected);
  });

  it("maps timeout to ProviderError category timeout (retryable)", async () => {
    const adapter = providerAdapter({
      invoke() {
        return new Promise<ProviderResponse>(() => undefined);
      },
    });
    await assert.rejects(
      () => invokeProvider(adapter, providerRequest, { timeoutMs: 20 }),
      (error: unknown) => {
        if (!(error instanceof ProviderError)) return false;
        assert.equal(error.code, ErrorCodes.PROVIDER);
        assert.equal(error.details?.category, "timeout");
        assert.equal(error.retryable, true);
        return true;
      },
    );
  });

  it("maps caller AbortController abort to ProviderError category cancelled", async () => {
    const controller = new AbortController();
    const adapter = providerAdapter({
      invoke() {
        return new Promise<ProviderResponse>(() => undefined);
      },
    });
    const pending = invokeProvider(adapter, providerRequest, { signal: controller.signal });
    controller.abort();
    await assert.rejects(pending, (error: unknown) => {
      if (!(error instanceof ProviderError)) return false;
      assert.equal(error.details?.category, "cancelled");
      assert.equal(error.retryable, false);
      return true;
    });
  });

  it("maps an adapter throw to ProviderError category provider-failed with the cause preserved", async () => {
    const rootCause = new Error("qa socket closed");
    const adapter = providerAdapter({
      async invoke() {
        throw rootCause;
      },
    });
    await assert.rejects(
      () => invokeProvider(adapter, providerRequest),
      (error: unknown) => {
        if (!(error instanceof ProviderError)) return false;
        assert.equal(error.details?.category, "provider-failed");
        assert.equal(error.cause, rootCause);
        return true;
      },
    );
  });

  it("rejects adapters without invoke() using ProviderError invalid-request", async () => {
    const adapter = providerAdapter({});
    await assert.rejects(
      () => invokeProvider(adapter, providerRequest),
      (error: unknown) => {
        if (!(error instanceof ProviderError)) return false;
        assert.equal(error.details?.category, "invalid-request");
        assert.match(error.message, /does not support invoke\(\)/);
        return true;
      },
    );
  });

  it("collectProviderStream yields start/delta/tool-call/done in adapter order", async () => {
    const adapter = providerAdapter({
      async *stream() {
        yield { type: "start", model: providerRequest.model };
        yield { type: "delta", text: "Hel" };
        yield { type: "tool-call", toolCall: { id: "call-1", name: "lookup", arguments: { id: 1 } } };
        yield { type: "done", response: { content: "Hello", finishReason: "stop" } };
      },
    });
    const types: string[] = [];
    for await (const event of collectProviderStream(adapter, providerRequest)) {
      types.push(event.type);
    }
    assert.deepEqual(types, ["start", "delta", "tool-call", "done"]);
  });

  it("collectProviderStream converts a stream error event into a ProviderError rejection", async () => {
    const adapter = providerAdapter({
      async *stream() {
        yield { type: "start" };
        yield { type: "error", error: { message: "qa rate limited", category: "rate-limit", retryable: true } };
      },
    });
    const seen: string[] = [];
    await assert.rejects(
      async () => {
        for await (const event of collectProviderStream(adapter, providerRequest)) {
          seen.push(event.type);
        }
      },
      (error: unknown) => {
        if (!(error instanceof ProviderError)) return false;
        assert.equal(error.message, "qa rate limited");
        assert.equal(error.details?.category, "rate-limit");
        assert.equal(error.retryable, true);
        return true;
      },
    );
    assert.deepEqual(seen, ["start"], "events before the terminal error are still yielded");
  });

  it("rejects when the adapter has no stream() method", async () => {
    const adapter = providerAdapter({});
    await assert.rejects(
      async () => {
        for await (const _event of collectProviderStream(adapter, providerRequest)) {
          // unreachable: stream is missing
        }
      },
      (error: unknown) => {
        if (!(error instanceof ProviderError)) return false;
        assert.equal(error.details?.category, "invalid-request");
        assert.match(error.message, /does not support stream\(\)/);
        return true;
      },
    );
  });
});

// ===========================================================================
// A3 — Agent and session runtime
// ===========================================================================

function agentDescriptor(overrides: Partial<AgentDescriptor> = {}): AgentDescriptor {
  return {
    id: "qa.agent",
    name: "QA Agent",
    version: "1.0.0",
    capabilities: [{ id: "chat.completion", version: "1.0.0" }],
    ...overrides,
  };
}

const agentRequest: AgentRequest = { input: "hello", sessionId: "session-qa" };

function agentAdapter(run: AgentAdapter["run"], overrides: Partial<AgentDescriptor> = {}): AgentAdapter {
  return { descriptor: agentDescriptor(overrides), run };
}

function isAgentError(error: unknown, category: string): boolean {
  assert.ok(error instanceof AgentError, "expected AgentError, got " + String(error));
  assert.equal(error.name, "AgentError");
  assert.equal(error.code, ErrorCodes.AGENT);
  assert.equal(error.details?.category, category);
  return true;
}

function isSessionError(error: unknown, category: string): boolean {
  assert.ok(error instanceof SessionError, "expected SessionError, got " + String(error));
  assert.equal(error.name, "SessionError");
  assert.equal(error.code, ErrorCodes.SESSION);
  assert.equal(error.details?.category, category);
  return true;
}

function steppingClock(): () => string {
  let tick = 0;
  return () => {
    tick += 1;
    return new Date(Date.UTC(2026, 0, 1, 0, 0, 0, tick)).toISOString();
  };
}

describe("Wave 02-A A3: agent run state machine", () => {
  it("allows created->running->succeeded|failed|cancelled and created->cancelled", () => {
    const valid: Array<[AgentState, AgentState]> = [
      ["created", "running"],
      ["running", "succeeded"],
      ["running", "failed"],
      ["running", "cancelled"],
      ["created", "cancelled"],
    ];
    for (const [from, to] of valid) {
      assert.doesNotThrow(() => assertAgentTransition(from, to), from + " -> " + to);
    }
    const machine = new AgentStateMachine();
    assert.equal(machine.state, "created");
    assert.equal(machine.transition("running"), "running");
    assert.equal(machine.transition("succeeded"), "succeeded");
    assert.equal(machine.canTransition("failed"), false, "succeeded is terminal");
  });

  it("throws AgentError with details { from, to, category: invalid-transition } on invalid transitions", () => {
    const invalid: Array<[AgentState, AgentState]> = [
      ["created", "succeeded"],
      ["created", "failed"],
      ["running", "created"],
      ["succeeded", "running"],
      ["failed", "succeeded"],
      ["cancelled", "running"],
      ["cancelled", "cancelled"],
    ];
    for (const [from, to] of invalid) {
      assert.throws(
        () => assertAgentTransition(from, to),
        (error: unknown) => {
          if (!isAgentError(error, "invalid-transition")) return false;
          assert.equal((error as AgentError).details?.from, from);
          assert.equal((error as AgentError).details?.to, to);
          return true;
        },
        from + " -> " + to,
      );
    }
  });
});

describe("Wave 02-A A3: createAgentRun", () => {
  it("cancel before start moves created -> cancelled and never invokes the adapter", async () => {
    let invoked = 0;
    const run = createAgentRun(
      agentAdapter(() => {
        invoked += 1;
        return Promise.resolve({ output: "late", finishReason: "stop" });
      }),
      agentRequest,
    );
    assert.equal(run.state(), "created");
    run.cancel("qa pre-cancel");
    assert.equal(run.state(), "cancelled");
    await assert.rejects(run.result(), (error: unknown) => {
      if (!isAgentError(error, "cancelled")) return false;
      assert.equal((error as AgentError).details?.reason, "qa pre-cancel");
      return true;
    });
    assert.equal(invoked, 0);
  });

  it("cancel during a run moves running -> cancelled and rejects with category cancelled", async () => {
    let observedSignal: AbortSignal | undefined;
    const run = createAgentRun(
      agentAdapter((_request, options) => {
        observedSignal = options?.signal;
        return new Promise<AgentResponse>(() => undefined);
      }),
      agentRequest,
    );
    const pending = run.result();
    assert.equal(run.state(), "running");
    run.cancel("qa mid-cancel");
    assert.equal(run.state(), "cancelled");
    assert.equal(observedSignal?.aborted, true, "the runtime must abort its signal on cancel");
    await assert.rejects(pending, (error: unknown) => isAgentError(error, "cancelled"));
  });

  it("cancel after a terminal state is a no-op and result stays stable", async () => {
    const response: AgentResponse = { output: "done", finishReason: "stop" };
    const run = createAgentRun(
      agentAdapter(() => Promise.resolve(response)),
      agentRequest,
    );
    const result = await run.result();
    assert.equal(run.state(), "succeeded");
    run.cancel("too late");
    assert.equal(run.state(), "succeeded");
    assert.equal(await run.result(), result);
    assert.equal(result, response);
  });

  it("enforces timeoutMs and rejects with AgentError category timeout", async () => {
    const run = createAgentRun(
      agentAdapter(() => new Promise<AgentResponse>(() => undefined)),
      agentRequest,
      { timeoutMs: 20 },
    );
    await assert.rejects(run.result(), (error: unknown) => isAgentError(error, "timeout"));
    assert.equal(run.state(), "cancelled");
  });

  it("maps adapter failure to AgentError category agent-failed with cause preserved", async () => {
    const rootCause = new Error("qa agent exploded");
    const run = createAgentRun(
      agentAdapter(() => Promise.reject(rootCause)),
      agentRequest,
    );
    await assert.rejects(run.result(), (error: unknown) => {
      if (!isAgentError(error, "agent-failed")) return false;
      assert.equal((error as AgentError).cause, rootCause);
      return true;
    });
    assert.equal(run.state(), "failed");
  });
});

describe("Wave 02-A A3: session state machine", () => {
  it("allows active <-> archived and active|archived -> deleted; deleted is terminal", () => {
    const valid: Array<[SessionStatus, SessionStatus]> = [
      ["active", "archived"],
      ["archived", "active"],
      ["active", "deleted"],
      ["archived", "deleted"],
    ];
    for (const [from, to] of valid) {
      assert.doesNotThrow(() => assertSessionTransition(from, to), from + " -> " + to);
    }
    const machine = new SessionStateMachine("deleted");
    assert.equal(machine.canTransition("active"), false);
    assert.equal(machine.canTransition("archived"), false);
    assert.equal(machine.canTransition("deleted"), false);
  });

  it("throws SessionError invalid-transition for invalid and terminal transitions", () => {
    const invalid: Array<[SessionStatus, SessionStatus]> = [
      ["active", "active"],
      ["archived", "archived"],
      ["deleted", "active"],
      ["deleted", "archived"],
      ["deleted", "deleted"],
    ];
    for (const [from, to] of invalid) {
      assert.throws(
        () => assertSessionTransition(from, to),
        (error: unknown) => {
          if (!isSessionError(error, "invalid-transition")) return false;
          assert.equal((error as SessionError).details?.from, from);
          assert.equal((error as SessionError).details?.to, to);
          return true;
        },
        from + " -> " + to,
      );
    }
    assert.throws(() => new SessionStateMachine("active").transition("active"), (error: unknown) =>
      isSessionError(error, "invalid-transition"),
    );
  });
});

describe("Wave 02-A A3: InMemorySessionStore", () => {
  it("creates, gets and lists sessions in insertion order with non-deleted filtering", async () => {
    const store = new InMemorySessionStore({ now: steppingClock() });
    const created = await store.create({ id: "qa-s1", title: "QA session" });
    assert.equal(created.status, "active");
    assert.equal(created.title, "QA session");
    assert.equal((await store.get("qa-s1"))?.id, "qa-s1");
    assert.equal(await store.get("qa-missing"), undefined);

    await store.create({ id: "qa-s2" });
    await store.create({ id: "qa-s3" });
    assert.deepEqual((await store.list()).map((session) => session.id), ["qa-s1", "qa-s2", "qa-s3"]);
    await store.delete("qa-s2");
    assert.deepEqual((await store.list()).map((session) => session.id), ["qa-s1", "qa-s3"]);
    assert.equal((await store.get("qa-s2"))?.status, "deleted");
  });

  it("assigns a monotonic per-session message sequence starting at 1", async () => {
    const store = new InMemorySessionStore({ now: steppingClock() });
    await store.create({ id: "qa-seq" });
    const first = await store.appendMessage("qa-seq", { role: "user", content: "one" });
    const second = await store.appendMessage("qa-seq", { role: "assistant", content: "two" });
    const third = await store.appendMessage("qa-seq", { role: "tool", content: "three" });
    assert.deepEqual([first.sequence, second.sequence, third.sequence], [1, 2, 3]);
    const listed = await store.messages("qa-seq");
    assert.deepEqual(listed.map((message) => message.sequence), [1, 2, 3]);
    assert.deepEqual(listed.map((message) => message.content), ["one", "two", "three"]);
  });

  it("implements archive/restore/delete lifecycle and rejects operations on deleted sessions", async () => {
    const store = new InMemorySessionStore({ now: steppingClock() });
    await store.create({ id: "qa-life" });
    assert.equal((await store.archive("qa-life")).status, "archived");
    assert.equal((await store.restore("qa-life")).status, "active");
    assert.equal(await store.delete("qa-life"), true);
    assert.equal(await store.delete("qa-life"), false, "second delete returns false");
    assert.equal(await store.delete("qa-missing"), false);

    await assert.rejects(store.appendMessage("qa-life", { role: "user", content: "x" }), (error: unknown) =>
      isSessionError(error, "deleted"),
    );
    await assert.rejects(store.messages("qa-life"), (error: unknown) => isSessionError(error, "deleted"));
    await assert.rejects(store.archive("qa-life"), (error: unknown) => isSessionError(error, "deleted"));
    await assert.rejects(store.restore("qa-life"), (error: unknown) => isSessionError(error, "deleted"));
    await assert.rejects(store.messages("qa-missing"), (error: unknown) => isSessionError(error, "not-found"));
  });

  it("saves and lists checkpoints with deep-clone integrity against later input mutation", async () => {
    const store = new InMemorySessionStore({ now: steppingClock() });
    await store.create({ id: "qa-cp" });
    const state = { turn: 1, nested: { notes: ["a"] } };
    const input: SessionCheckpoint = {
      id: "cp-1",
      sessionId: "qa-cp",
      sequence: 1,
      createdAt: "2026-12-26T00:00:00.000Z",
      state,
    };
    const saved = await store.saveCheckpoint(input);
    assert.deepEqual(saved.state, { turn: 1, nested: { notes: ["a"] } });

    // Mutate the caller's input after save; the stored checkpoint must not change.
    state.turn = 99;
    (state.nested.notes as string[]).push("mutated");
    input.metadata = { polluted: true };
    const listed = await store.listCheckpoints("qa-cp");
    assert.equal(listed.length, 1);
    assert.deepEqual(listed[0]?.state, { turn: 1, nested: { notes: ["a"] } });
    assert.equal(listed[0]?.metadata, undefined);

    // Mutate a returned copy; the stored checkpoint must not change either.
    const returned = listed[0];
    assert.ok(returned !== undefined);
    (returned.state as { turn: number }).turn = 77;
    const reread = await store.listCheckpoints("qa-cp");
    assert.equal((reread[0]?.state as { turn: number }).turn, 1);
  });

  it("resumes by checkpointId, latest checkpoint and fromSequence with the correct message window", async () => {
    const store = new InMemorySessionStore({ now: steppingClock() });
    await store.create({ id: "qa-resume" });
    await store.appendMessage("qa-resume", { role: "user", content: "m1" });
    await store.appendMessage("qa-resume", { role: "assistant", content: "m2" });
    await store.appendMessage("qa-resume", { role: "user", content: "m3" });

    await store.saveCheckpoint({
      id: "cp-1",
      sessionId: "qa-resume",
      sequence: 1,
      createdAt: "2026-12-26T00:00:01.000Z",
      state: { cursor: 1 },
    });
    await store.saveCheckpoint({
      id: "cp-2",
      sessionId: "qa-resume",
      sequence: 2,
      createdAt: "2026-12-26T00:00:02.000Z",
      state: { cursor: 2 },
    });

    // Latest checkpoint by default (cp-2 at sequence 2) -> only m3 remains.
    const latest = await store.resume("qa-resume");
    assert.equal(latest.checkpoint?.id, "cp-2");
    assert.deepEqual(latest.messages.map((message) => message.content), ["m3"]);
    assert.equal(latest.nextSequence, 4);
    assert.equal(latest.session.id, "qa-resume");

    // Explicit checkpointId -> cp-1 at sequence 1 -> m2, m3 remain.
    const byId = await store.resume("qa-resume", { checkpointId: "cp-1" });
    assert.equal(byId.checkpoint?.id, "cp-1");
    assert.deepEqual(byId.messages.map((message) => message.sequence), [2, 3]);
    assert.equal(byId.nextSequence, 4);

    // fromSequence overrides the checkpoint cursor -> sequence > 2 -> m3 only.
    const fromSeq = await store.resume("qa-resume", { fromSequence: 2 });
    assert.equal(fromSeq.checkpoint?.id, "cp-2");
    assert.deepEqual(fromSeq.messages.map((message) => message.sequence), [3]);

    // checkpointId + fromSequence: checkpoint selected by id, cursor from sequence.
    const combined = await store.resume("qa-resume", { checkpointId: "cp-1", fromSequence: 1 });
    assert.equal(combined.checkpoint?.id, "cp-1");
    assert.deepEqual(combined.messages.map((message) => message.sequence), [2, 3]);

    // Unknown checkpoint id on this session is not-found.
    await assert.rejects(store.resume("qa-resume", { checkpointId: "cp-missing" }), (error: unknown) =>
      isSessionError(error, "not-found"),
    );
  });

  it("isolates messages, sequences and checkpoints across sessions", async () => {
    const store = new InMemorySessionStore({ now: steppingClock() });
    await store.create({ id: "qa-a" });
    await store.create({ id: "qa-b" });

    await store.appendMessage("qa-a", { role: "user", content: "a1" });
    await store.appendMessage("qa-a", { role: "user", content: "a2" });
    const b1 = await store.appendMessage("qa-b", { role: "user", content: "b1" });
    assert.equal(b1.sequence, 1, "each session has its own sequence counter");

    assert.deepEqual((await store.messages("qa-a")).map((message) => message.content), ["a1", "a2"]);
    assert.deepEqual((await store.messages("qa-b")).map((message) => message.content), ["b1"]);

    // Same checkpoint id is allowed independently per session.
    await store.saveCheckpoint({
      id: "cp-shared",
      sessionId: "qa-a",
      sequence: 2,
      createdAt: "2026-12-26T00:00:00.000Z",
      state: { owner: "a" },
    });
    await store.saveCheckpoint({
      id: "cp-shared",
      sessionId: "qa-b",
      sequence: 1,
      createdAt: "2026-12-26T00:00:00.000Z",
      state: { owner: "b" },
    });
    assert.equal((await store.listCheckpoints("qa-a"))[0]?.state.owner, "a");
    assert.equal((await store.listCheckpoints("qa-b"))[0]?.state.owner, "b");
    assert.deepEqual((await store.resume("qa-b", { checkpointId: "cp-shared" })).messages, []);

    // Deleting/archiving one session leaves the other untouched.
    await store.delete("qa-a");
    assert.equal((await store.get("qa-b"))?.status, "active");
    assert.deepEqual((await store.list()).map((session) => session.id), ["qa-b"]);
    await assert.rejects(store.messages("qa-a"), (error: unknown) => isSessionError(error, "deleted"));
    assert.equal((await store.messages("qa-b")).length, 1);
  });
});
