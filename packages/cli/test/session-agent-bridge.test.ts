import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ErrorCodes,
  SessionError,
  SessionRoles,
  type AgentAdapter,
  type AgentRequest,
  type AgentResponse,
  type AgentRunOptions,
  type SessionCheckpoint,
  type SessionDescriptor,
  type SessionMessage,
  type SessionStore,
} from "@nexus/contracts";
import {
  applyToolPolicy,
  type AgentToolPolicy,
  type AgentToolSpec,
  type RunAgentInSessionInput,
  type RunAgentInSessionResult,
  runAgentInSession,
} from "../dist/session/session-agent-bridge.js";

/* ------------------------------------------------------------------ */
/* In-memory fake SessionStore (contract-conforming, tests only)      */
/* ------------------------------------------------------------------ */

interface FakeSession {
  id: string;
  title?: string;
  createdAt: string;
  updatedAt: string;
  metadata: Record<string, unknown>;
  status: "active" | "archived" | "deleted";
}

interface FakeCheckpoint {
  id: string;
  sessionId: string;
  sequence: number;
  createdAt: string;
  state: Record<string, unknown>;
}

class FakeSessionStore implements SessionStore {
  private sessions = new Map<string, FakeSession>();
  private messageStore = new Map<string, SessionMessage[]>();
  private checkpoints = new Map<string, FakeCheckpoint[]>();
  private sequences = new Map<string, number>();

  async create(input?: { id?: string; title?: string; metadata?: Record<string, unknown> }): Promise<SessionDescriptor> {
    const id = input?.id ?? crypto.randomUUID();
    const now = new Date().toISOString();
    const session: FakeSession = {
      id,
      title: input?.title,
      createdAt: now,
      updatedAt: now,
      metadata: input?.metadata ?? {},
      status: "active",
    };
    this.sessions.set(id, session);
    this.messageStore.set(id, []);
    this.checkpoints.set(id, []);
    this.sequences.set(id, 0);
    return {
      id,
      title: session.title,
      createdAt: now,
      updatedAt: now,
      metadata: session.metadata,
      status: session.status,
    };
  }

  async get(id: string): Promise<SessionDescriptor | undefined> {
    const s = this.sessions.get(id);
    if (!s) return undefined;
    return {
      id: s.id,
      title: s.title,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      metadata: s.metadata,
      status: s.status,
    };
  }

  async appendMessage(sessionId: string, input: { role: string; content: string; metadata?: Record<string, unknown>; runId?: string; correlationId?: string; causationId?: string; eventId?: string }): Promise<SessionMessage> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new SessionError(`Session "${sessionId}" not found`);
    const seq = (this.sequences.get(sessionId) ?? 0) + 1;
    this.sequences.set(sessionId, seq);
    const message: SessionMessage = {
      id: crypto.randomUUID(),
      sessionId,
      role: input.role as (typeof SessionRoles)[number],
      content: input.content,
      createdAt: new Date().toISOString(),
      sequence: seq,
      ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
      ...(input.runId !== undefined ? { runId: input.runId } : {}),
      ...(input.correlationId !== undefined ? { correlationId: input.correlationId } : {}),
    };
    this.messageStore.get(sessionId)!.push(message);
    return message;
  }

  async messages(sessionId: string): Promise<SessionMessage[]> {
    return [...(this.messageStore.get(sessionId) ?? [])];
  }

  async saveCheckpoint(checkpoint: SessionCheckpoint): Promise<SessionCheckpoint> {
    const cps = this.checkpoints.get(checkpoint.sessionId) ?? [];
    cps.push({ ...checkpoint });
    this.checkpoints.set(checkpoint.sessionId, cps);
    return { ...checkpoint };
  }

  async resume(sessionId: string): Promise<{ session: SessionDescriptor; messages: SessionMessage[]; nextSequence: number }> {
    const session = await this.get(sessionId);
    if (!session) throw new SessionError(`Session "${sessionId}" not found`);
    const msgs = await this.messages(sessionId);
    return { session, messages: msgs, nextSequence: (this.sequences.get(sessionId) ?? 0) + 1 };
  }

  async archive(): Promise<void> {
    throw new SessionError("archive not supported by fake");
  }

  async list(): Promise<SessionDescriptor[]> {
    return [...this.sessions.values()].map((s) => ({
      id: s.id,
      title: s.title,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      metadata: s.metadata,
      status: s.status,
    }));
  }

  async delete(): Promise<boolean> {
    return false;
  }

  // Test-only inspection helpers
  getSessionMessages(sessionId: string): SessionMessage[] {
    return [...(this.messageStore.get(sessionId) ?? [])];
  }

  getSessionCheckpoints(sessionId: string): FakeCheckpoint[] {
    return [...(this.checkpoints.get(sessionId) ?? [])];
  }
}

/* ------------------------------------------------------------------ */
/* Fake agent                                                         */
/* ------------------------------------------------------------------ */

interface FakeAgentCall {
  request: AgentRequest;
  options: AgentRunOptions;
}

class FakeAgent implements AgentAdapter {
  readonly descriptor = { id: "fake.agent", name: "Fake Agent", version: "0.1.0", capabilities: [] };
  calls: FakeAgentCall[] = [];
  response: AgentResponse = {
    output: "fake-response",
    finishReason: "stop",
  };
  shouldThrow = false;

  async run(request: AgentRequest, options?: AgentRunOptions): Promise<AgentResponse> {
    this.calls.push({ request, options: options ?? {} });
    if (this.shouldThrow) throw new Error("agent boom");
    return { ...this.response };
  }
}

/* ------------------------------------------------------------------ */
/* Helpers                                                            */
/* ------------------------------------------------------------------ */

function makeStore(): FakeSessionStore {
  return new FakeSessionStore();
}

function makeAgent(): FakeAgent {
  return new FakeAgent();
}

async function seedSession(store: FakeSessionStore, title = "seed"): Promise<string> {
  const created = await store.create({ title });
  await store.appendMessage(created.id, { role: "user", content: "hello" });
  await store.appendMessage(created.id, { role: "assistant", content: "hi there" });
  return created.id;
}

/* ------------------------------------------------------------------ */
/* Tests                                                              */
/* ------------------------------------------------------------------ */

describe("applyToolPolicy", () => {
  const tools: AgentToolSpec[] = [
    { name: "read", description: "read file" },
    { name: "write", description: "write file" },
    { name: "delete", description: "delete file" },
  ];

  it("undefined policy allows all", () => {
    assert.deepEqual(applyToolPolicy(tools, undefined), tools);
  });

  it('when "allow-all" allows all', () => {
    assert.deepEqual(applyToolPolicy(tools, { when: "allow-all" }), tools);
  });

  it('when "deny-list" removes denied tools', () => {
    const result = applyToolPolicy(tools, { when: "deny-list", deny: ["delete"] });
    assert.deepEqual(result.map((t) => t.name), ["read", "write"]);
  });

  it('when "deny-list" uses policy.tools as deny list', () => {
    const result = applyToolPolicy(tools, { when: "deny-list", tools: ["delete"] });
    assert.deepEqual(result.map((t) => t.name), ["read", "write"]);
  });

  it('when "allow-list" keeps only allowed tools', () => {
    const result = applyToolPolicy(tools, { when: "allow-list", allow: ["read", "write"] });
    assert.deepEqual(result.map((t) => t.name), ["read", "write"]);
  });

  it('when "allow-list" uses policy.tools as allow list', () => {
    const result = applyToolPolicy(tools, { when: "allow-list", tools: ["read"] });
    assert.deepEqual(result.map((t) => t.name), ["read"]);
  });

  it("deny wins over allow", () => {
    const result = applyToolPolicy(tools, {
      when: "allow-list",
      allow: ["read", "delete"],
      deny: ["delete"],
    });
    assert.deepEqual(result.map((t) => t.name), ["read"]);
  });

  it("deny wins over allow (deny-list + allow)", () => {
    const result = applyToolPolicy(tools, {
      when: "deny-list",
      deny: ["delete"],
      allow: ["read", "write", "delete"],
    });
    assert.deepEqual(result.map((t) => t.name), ["read", "write"]);
  });
});

describe("runAgentInSession", () => {
  it("creates a session on missing sessionId when createIfMissing is not false", async () => {
    const store = makeStore();
    const agent = makeAgent();

    const result: RunAgentInSessionResult = await runAgentInSession({
      store,
      agent,
      title: "new session",
      tools: [{ name: "read" }],
    });

    assert.ok(result.sessionId);
    const session = await store.get(result.sessionId);
    assert.ok(session);
    assert.equal(session?.title, "new session");
    assert.equal(agent.calls.length, 1);
  });

  it("does not create when createIfMissing=false and no sessionId", async () => {
    const store = makeStore();
    const agent = makeAgent();

    await assert.rejects(
      runAgentInSession({ store, agent, createIfMissing: false }),
      (err: Error) => err instanceof SessionError && err.code === ErrorCodes.SESSION,
    );
  });

  it("throws NEXUS_SESSION session.not-found for unknown sessionId", async () => {
    const store = makeStore();
    const agent = makeAgent();

    await assert.rejects(
      runAgentInSession({ store, agent, sessionId: "no-such-session" }),
      (err: Error) => {
        assert.ok(err instanceof SessionError);
        assert.equal(err.code, ErrorCodes.SESSION);
        return true;
      },
    );
  });

  it("uses existing session when sessionId is given", async () => {
    const store = makeStore();
    const agent = makeAgent();
    const sessionId = await seedSession(store);

    const result = await runAgentInSession({ store, agent, sessionId, title: "ignored" });

    assert.equal(result.sessionId, sessionId);
    const session = await store.get(sessionId);
    assert.equal(session?.title, "seed"); // title not overwritten
  });

  it("appends assistant message before saving checkpoint", async () => {
    const store = makeStore();
    const agent = makeAgent();
    const sessionId = await seedSession(store);

    await runAgentInSession({ store, agent, sessionId });

    const msgs = store.getSessionMessages(sessionId);
    const assistantMsgs = msgs.filter((m) => m.role === "assistant");
    // seed adds 1 assistant, run adds 1 more
    assert.equal(assistantMsgs.length, 2);
    assert.equal(assistantMsgs[1]?.content, "fake-response");

    const cps = store.getSessionCheckpoints(sessionId);
    assert.equal(cps.length, 1);
    assert.equal(cps[0]?.state.lastFinishReason, "stop");
  });

  it("checkpoint id is deterministic: run-${messages.length}", async () => {
    const store = makeStore();
    const agent = makeAgent();
    const sessionId = await seedSession(store); // 2 messages

    await runAgentInSession({ store, agent, sessionId });

    const cps = store.getSessionCheckpoints(sessionId);
    assert.equal(cps[0]?.id, "run-2");
  });

  it("passes filtered tools to agent request options", async () => {
    const store = makeStore();
    const agent = makeAgent();
    const sessionId = await seedSession(store);

    const tools: AgentToolSpec[] = [
      { name: "read" },
      { name: "write" },
      { name: "delete" },
    ];

    await runAgentInSession({
      store,
      agent,
      sessionId,
      policy: { when: "deny-list", deny: ["delete"] },
      tools,
    });

    const sentTools = agent.calls[0]?.request?.options?.tools as AgentToolSpec[] | undefined;
    assert.ok(sentTools);
    assert.deepEqual(sentTools.map((t) => t.name), ["read", "write"]);
  });

  it("passes historyCount in agent run context", async () => {
    const store = makeStore();
    const agent = makeAgent();
    const sessionId = await seedSession(store); // 2 messages

    await runAgentInSession({ store, agent, sessionId });

    const ctx = agent.calls[0]?.options?.context;
    assert.ok(ctx);
    assert.equal(ctx?.sessionId, sessionId);
    assert.equal(ctx?.metadata?.historyCount, 2);
  });

  it("uses last user message as prompt", async () => {
    const store = makeStore();
    const agent = makeAgent();
    const sessionId = await seedSession(store);

    await runAgentInSession({ store, agent, sessionId });

    assert.equal(agent.calls[0]?.request?.input, "hello");
  });

  it("uses empty prompt when no user message exists", async () => {
    const store = makeStore();
    const agent = makeAgent();
    const created = await store.create({ title: "empty" });

    await runAgentInSession({ store, agent, sessionId: created.id });

    assert.equal(agent.calls[0]?.request?.input, "");
  });

  it("passes signal and timeoutMs to agent run options", async () => {
    const store = makeStore();
    const agent = makeAgent();
    const controller = new AbortController();
    const sessionId = await seedSession(store);

    await runAgentInSession({
      store,
      agent,
      sessionId,
      signal: controller.signal,
      timeoutMs: 5000,
    });

    const opts = agent.calls[0]?.options;
    assert.equal(opts?.signal, controller.signal);
    assert.equal(opts?.timeoutMs, 5000);
  });

  it("propagates agent errors", async () => {
    const store = makeStore();
    const agent = makeAgent();
    agent.shouldThrow = true;
    const sessionId = await seedSession(store);

    await assert.rejects(runAgentInSession({ store, agent, sessionId }), /agent boom/);
  });

  it("returns response, appended message and checkpoint", async () => {
    const store = makeStore();
    const agent = makeAgent();
    const sessionId = await seedSession(store);

    const result = await runAgentInSession({ store, agent, sessionId });

    assert.equal(result.response.output, "fake-response");
    assert.equal(result.response.finishReason, "stop");
    assert.equal(result.appended.role, "assistant");
    assert.equal(result.appended.content, "fake-response");
    assert.ok(result.checkpoint.id);
    assert.equal(result.checkpoint.sessionId, sessionId);
  });

  it("passes usage and finishReason in appended message metadata", async () => {
    const store = makeStore();
    const agent = makeAgent();
    agent.response = {
      output: "done",
      finishReason: "length",
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    };
    const sessionId = await seedSession(store);

    await runAgentInSession({ store, agent, sessionId });

    const msgs = store.getSessionMessages(sessionId);
    const last = msgs[msgs.length - 1];
    assert.equal(last?.metadata?.finishReason, "length");
    assert.deepEqual(last?.metadata?.usage, { inputTokens: 10, outputTokens: 5, totalTokens: 15 });
  });

  it("rejects when store lacks saveCheckpoint", async () => {
    const store = makeStore();
    const agent = makeAgent();
    const sessionId = await seedSession(store);
    // Hide saveCheckpoint via a Proxy (class methods live on the prototype)
    const storeNoCp = new Proxy(store, {
      get(target: unknown, prop: string | symbol) {
        if (prop === "saveCheckpoint") return undefined;
        return Reflect.get(target as object, prop, target as object);
      },
    }) as unknown as SessionStore;

    await assert.rejects(
      runAgentInSession({ store: storeNoCp, agent, sessionId }),
      (err: Error) => err instanceof SessionError && err.code === ErrorCodes.SESSION,
    );
  });

  it("uses caller-provided signal for both options.signal and context.signal", async () => {
    const store = makeStore();
    const agent = makeAgent();
    const controller = new AbortController();
    const sessionId = await seedSession(store);

    await runAgentInSession({ store, agent, sessionId, signal: controller.signal });

    const opts = agent.calls[0]?.options;
    assert.equal(opts?.signal, controller.signal);
    assert.equal(opts?.context?.signal, controller.signal);
  });
});
