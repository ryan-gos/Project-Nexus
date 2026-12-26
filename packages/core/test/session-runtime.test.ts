import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ErrorCodes,
  SessionError,
  type AppendMessageInput,
  type ResumeResult,
  type SessionCheckpoint,
  type SessionDescriptor,
  type SessionMessage,
  type SessionStatus,
  type SessionStore,
} from "@nexus/contracts";
import { InMemorySessionStore, SessionStateMachine, assertSessionTransition, isSessionStatus } from "@nexus/core";

function isSessionErrorWith(category: string): (error: unknown) => boolean {
  return (error: unknown): boolean => {
    assert.ok(error instanceof SessionError, "expected SessionError, got " + String(error));
    assert.equal(error.name, "SessionError");
    assert.equal(error.code, ErrorCodes.SESSION);
    assert.equal(error.details?.category, category);
    return true;
  };
}

function steppingClock(): () => string {
  let tick = 0;
  return () => {
    tick += 1;
    return new Date(Date.UTC(2026, 0, 1, 0, 0, 0, tick)).toISOString();
  };
}

function checkpointOf(
  sessionId: string,
  id: string,
  sequence: number,
  state: Record<string, unknown> = { turn: sequence },
): SessionCheckpoint {
  return {
    id,
    sessionId,
    sequence,
    createdAt: "2026-12-26T00:00:00.000Z",
    state,
  };
}

describe("Session lifecycle state machine", () => {
  it("allows active <-> archived and active|archived -> deleted", () => {
    const valid: Array<[SessionStatus, SessionStatus]> = [
      ["active", "archived"],
      ["active", "deleted"],
      ["archived", "active"],
      ["archived", "deleted"],
    ];
    for (const [from, to] of valid) {
      assert.doesNotThrow(() => assertSessionTransition(from, to), from + " -> " + to);
    }
  });

  it("rejects invalid transitions and unknown states with SessionError invalid-transition", () => {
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
          if (!isSessionErrorWith("invalid-transition")(error)) return false;
          assert.equal((error as SessionError).details?.from, from);
          assert.equal((error as SessionError).details?.to, to);
          return true;
        },
        from + " -> " + to + " must be rejected",
      );
    }
    assert.throws(
      () => assertSessionTransition("closed" as SessionStatus, "active"),
      isSessionErrorWith("invalid-transition"),
    );
    assert.throws(
      () => assertSessionTransition("active", "paused" as SessionStatus),
      isSessionErrorWith("invalid-transition"),
    );
    assert.throws(() => new SessionStateMachine("bogus" as SessionStatus), isSessionErrorWith("invalid-transition"));
    assert.equal(isSessionStatus("active"), true);
    assert.equal(isSessionStatus("deleted"), true);
    assert.equal(isSessionStatus("closed"), false);
    assert.equal(isSessionStatus(undefined), false);
  });

  it("enforces transitions in SessionStateMachine", () => {
    const machine = new SessionStateMachine();
    assert.equal(machine.state, "active");
    assert.equal(machine.canTransition("archived"), true);
    assert.equal(machine.canTransition("deleted"), true);
    assert.equal(machine.canTransition("active"), false);
    assert.equal(machine.transition("archived"), "archived");
    assert.equal(machine.transition("active"), "active");
    assert.equal(machine.transition("deleted"), "deleted");
    assert.equal(machine.canTransition("active"), false);
    assert.throws(() => machine.transition("active"), isSessionErrorWith("invalid-transition"));
    assert.equal(machine.state, "deleted");
  });
});

describe("InMemorySessionStore — sessions", () => {
  it("creates sessions with generated UUIDs, active status and timestamps", async () => {
    const store = new InMemorySessionStore({ now: steppingClock() });
    const session = await store.create({
      title: "Chat",
      agentId: "agent.echo",
      providerId: "echo",
      metadata: { pinned: true },
    });
    assert.match(session.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    assert.equal(session.status, "active");
    assert.equal(session.title, "Chat");
    assert.equal(session.agentId, "agent.echo");
    assert.equal(session.providerId, "echo");
    assert.deepEqual(session.metadata, { pinned: true });
    assert.match(session.createdAt, /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(session.createdAt, session.updatedAt);

    const custom = await store.create({ id: "session-fixed" });
    assert.equal(custom.id, "session-fixed");
    assert.equal(custom.status, "active");
    assert.deepEqual(custom.metadata, {});
    await assert.rejects(store.create({ id: "session-fixed" }), isSessionErrorWith("conflict"));

    assert.equal(await store.get("missing"), undefined);
    const fetched = await store.get("session-fixed");
    assert.equal(fetched?.id, "session-fixed");
  });

  it("returns defensive copies of descriptors", async () => {
    const store = new InMemorySessionStore();
    const inputMetadata = { nested: { count: 1 } };
    const created = await store.create({ metadata: inputMetadata });
    const createdFromOwn = await store.create({ metadata: { nested: { count: 1 } } });
    inputMetadata.nested.count = 99;
    const stored = await store.get(created.id);
    assert.equal((stored?.metadata.nested as { count: number }).count, 1);

    (createdFromOwn.metadata as { nested: { count: number } }).nested.count = 42;
    const reread = await store.get(createdFromOwn.id);
    assert.equal((reread?.metadata.nested as { count: number }).count, 1);
  });

  it("lists non-deleted sessions and supports archive/restore/delete", async () => {
    const store = new InMemorySessionStore({ now: steppingClock() });
    const a = await store.create({ id: "a" });
    await store.create({ id: "b" });
    await store.create({ id: "c" });
    assert.deepEqual((await store.list()).map((s) => s.id), ["a", "b", "c"]);

    const archived = await store.archive(a.id);
    assert.equal(archived.status, "archived");
    assert.equal(archived.updatedAt > a.createdAt, true);
    await assert.rejects(store.archive(a.id), isSessionErrorWith("invalid-transition"));
    const restored = await store.restore(a.id);
    assert.equal(restored.status, "active");
    await assert.rejects(store.restore(a.id), isSessionErrorWith("invalid-transition"));

    assert.equal(await store.delete("b"), true);
    assert.equal(await store.delete("b"), false, "deleting twice returns false");
    assert.equal(await store.delete("missing"), false);
    assert.equal((await store.get("b"))?.status, "deleted");
    assert.deepEqual((await store.list()).map((s) => s.id), ["a", "c"]);
    await assert.rejects(store.archive("b"), isSessionErrorWith("deleted"));
    await assert.rejects(store.restore("b"), isSessionErrorWith("deleted"));
    // deleted is terminal in the state machine.
    assert.throws(() => assertSessionTransition("deleted", "active"), isSessionErrorWith("invalid-transition"));
  });
});

describe("InMemorySessionStore — messages", () => {
  it("assigns a monotonic per-session sequence starting at 1 and stores correlation fields", async () => {
    const store = new InMemorySessionStore({ now: steppingClock() });
    const session = await store.create({ id: "s1" });
    const first = await store.appendMessage("s1", { role: "user", content: "hello", metadata: { source: "cli" } });
    const second = await store.appendMessage("s1", {
      role: "assistant",
      content: "hi",
      runId: "run-1",
      correlationId: "corr-1",
      causationId: "cause-1",
      eventId: "event-1",
    });
    const third = await store.appendMessage("s1", { role: "tool", content: "result" });

    assert.equal(first.sequence, 1);
    assert.equal(second.sequence, 2);
    assert.equal(third.sequence, 3);
    assert.equal(first.sessionId, "s1");
    assert.match(first.id, /^[0-9a-f-]{36}$/);
    assert.deepEqual(first.metadata, { source: "cli" });
    assert.equal(second.runId, "run-1");
    assert.equal(second.correlationId, "corr-1");
    assert.equal(second.causationId, "cause-1");
    assert.equal(second.eventId, "event-1");

    const listed = await store.messages("s1");
    assert.deepEqual(listed.map((m) => m.sequence), [1, 2, 3]);
    assert.deepEqual(listed.map((m) => m.content), ["hello", "hi", "result"]);

    const updated = await store.get("s1");
    assert.equal(updated !== undefined && updated.updatedAt > session.updatedAt, true);
  });

  it("rejects appendMessage/messages for missing and deleted sessions", async () => {
    const store = new InMemorySessionStore();
    const session = await store.create({ id: "s1" });
    await assert.rejects(store.appendMessage("missing", { role: "user", content: "x" }), isSessionErrorWith("not-found"));
    await assert.rejects(store.messages("missing"), isSessionErrorWith("not-found"));
    await assert.rejects(
      store.appendMessage("s1", { role: "bogus" as never, content: "x" }),
      isSessionErrorWith("invalid-message"),
    );
    assert.equal(await store.delete(session.id), true);
    await assert.rejects(store.appendMessage("s1", { role: "user", content: "x" }), isSessionErrorWith("deleted"));
    await assert.rejects(store.messages("s1"), isSessionErrorWith("deleted"));
    assert.equal((await store.get("s1"))?.status, "deleted");
  });

  it("deep-clones stored messages so caller mutation cannot corrupt the store", async () => {
    const store = new InMemorySessionStore();
    await store.create({ id: "s1" });
    const metadata = { tags: ["a"] };
    const input: AppendMessageInput = { role: "user", content: "hi", metadata };
    const appended = await store.appendMessage("s1", input);
    metadata.tags.push("mutated");
    appended.metadata = { tags: ["mutated"] };
    const stored = await store.messages("s1");
    assert.equal(stored.length, 1);
    assert.deepEqual(stored[0]?.metadata, { tags: ["a"] });
  });

  it("returns copies from messages() so caller mutation cannot corrupt the store", async () => {
    const store = new InMemorySessionStore();
    await store.create({ id: "s1" });
    await store.appendMessage("s1", { role: "user", content: "hi" });
    const messages = await store.messages("s1");
    const first = messages[0];
    assert.ok(first !== undefined);
    first.content = "mutated";
    messages.push({ ...first });
    const again = await store.messages("s1");
    assert.equal(again.length, 1);
    assert.equal(again[0]?.content, "hi");
  });
});

describe("InMemorySessionStore — checkpoints and resume", () => {
  it("saves checkpoints with deep-cloned state and lists them in sequence order", async () => {
    const store = new InMemorySessionStore();
    await store.create({ id: "s1" });
    const state = { turn: 1, nested: { scratch: ["x"] } };
    const input: SessionCheckpoint = {
      id: "cp-1",
      sessionId: "s1",
      sequence: 2,
      createdAt: "2026-12-26T00:00:01.000Z",
      state,
      metadata: { label: "first" },
    };
    const saved = await store.saveCheckpoint(input);
    assert.deepEqual(saved.state, { turn: 1, nested: { scratch: ["x"] } });
    // Mutating the input after save must not change the stored checkpoint.
    state.turn = 99;
    state.nested.scratch.push("mutated");
    // Mutating the returned copy must not change the stored checkpoint.
    saved.state.nested = { scratch: ["replaced"] };
    saved.metadata = { label: "changed" };

    const cp2 = await store.saveCheckpoint(checkpointOf("s1", "cp-2", 5, { turn: 5 }));
    assert.equal(cp2.sequence, 5);
    const listed = await store.listCheckpoints("s1");
    assert.deepEqual(listed.map((c) => c.id), ["cp-1", "cp-2"]);
    assert.deepEqual(listed[0]?.state, { turn: 1, nested: { scratch: ["x"] } });
    assert.deepEqual(listed[0]?.metadata, { label: "first" });

    // listCheckpoints returns copies.
    const listedFirst = listed[0];
    assert.ok(listedFirst !== undefined);
    listedFirst.state.turn = 123;
    const again = await store.listCheckpoints("s1");
    assert.equal(again[0]?.state.turn, 1);
  });

  it("validates checkpoint session, id, sequence, monotonicity and state", async () => {
    const store = new InMemorySessionStore();
    await store.create({ id: "s1" });
    await store.create({ id: "s2" });

    await assert.rejects(store.saveCheckpoint(checkpointOf("missing", "cp-0", 0)), isSessionErrorWith("not-found"));
    await assert.rejects(store.saveCheckpoint(checkpointOf("s1", "", 0)), isSessionErrorWith("invalid-checkpoint"));
    await assert.rejects(store.saveCheckpoint(checkpointOf("s1", "cp-neg", -1)), isSessionErrorWith("invalid-checkpoint"));
    await assert.rejects(store.saveCheckpoint(checkpointOf("s1", "cp-frac", 1.5)), isSessionErrorWith("invalid-checkpoint"));
    await assert.rejects(
      store.saveCheckpoint(checkpointOf("s1", "cp-array", 0, [] as unknown as Record<string, unknown>)),
      isSessionErrorWith("invalid-checkpoint"),
    );
    await assert.rejects(
      store.saveCheckpoint(checkpointOf("s1", "cp-null", 0, null as unknown as Record<string, unknown>)),
      isSessionErrorWith("invalid-checkpoint"),
    );
    await assert.rejects(
      store.saveCheckpoint({ ...checkpointOf("s1", "cp-bad-created", 0), createdAt: "" }),
      isSessionErrorWith("invalid-checkpoint"),
    );

    await store.saveCheckpoint(checkpointOf("s1", "cp-3", 3));
    await assert.rejects(store.saveCheckpoint(checkpointOf("s1", "cp-2", 2)), isSessionErrorWith("invalid-checkpoint"));
    await assert.rejects(store.saveCheckpoint(checkpointOf("s1", "cp-3", 3)), isSessionErrorWith("conflict"));
    // Equal sequence is allowed (non-decreasing).
    const sameSequence = await store.saveCheckpoint(checkpointOf("s1", "cp-3b", 3));
    assert.equal(sameSequence.sequence, 3);
    // Checkpoints are scoped per session.
    const otherCheckpoint = await store.saveCheckpoint(checkpointOf("s2", "cp-other", 0));
    assert.equal(otherCheckpoint.sequence, 0);
    await assert.rejects(store.listCheckpoints("missing"), isSessionErrorWith("not-found"));
    await store.delete("s1");
    await assert.rejects(store.saveCheckpoint(checkpointOf("s1", "cp-deleted", 9)), isSessionErrorWith("deleted"));
    await assert.rejects(store.listCheckpoints("s1"), isSessionErrorWith("deleted"));
  });

  it("resumes from the latest checkpoint, a specific checkpoint or an explicit fromSequence", async () => {
    const store = new InMemorySessionStore();
    await store.create({ id: "s1" });
    for (let index = 1; index <= 5; index += 1) {
      await store.appendMessage("s1", { role: "user", content: "m" + index });
    }
    await store.saveCheckpoint(checkpointOf("s1", "cp-2", 2, { turn: 2 }));
    await store.saveCheckpoint(checkpointOf("s1", "cp-4", 4, { turn: 4 }));

    const latest: ResumeResult = await store.resume("s1");
    assert.equal(latest.session.id, "s1");
    assert.equal(latest.checkpoint?.id, "cp-4");
    assert.deepEqual(latest.messages.map((m) => m.sequence), [5]);
    assert.equal(latest.nextSequence, 6);

    const byId = await store.resume("s1", { checkpointId: "cp-2" });
    assert.equal(byId.checkpoint?.id, "cp-2");
    assert.deepEqual(byId.messages.map((m) => m.sequence), [3, 4, 5]);

    const bySequence = await store.resume("s1", { fromSequence: 1 });
    assert.equal(bySequence.checkpoint?.id, "cp-4");
    assert.deepEqual(bySequence.messages.map((m) => m.sequence), [2, 3, 4, 5]);
    assert.equal(bySequence.nextSequence, 6);

    const explicitWins = await store.resume("s1", { checkpointId: "cp-4", fromSequence: 0 });
    assert.deepEqual(explicitWins.messages.map((m) => m.sequence), [1, 2, 3, 4, 5]);

    const all = await store.resume("s1", { fromSequence: 0 });
    assert.equal(all.messages.length, 5);

    // The next append continues the sequence.
    const appended = await store.appendMessage("s1", { role: "user", content: "m6" });
    assert.equal(appended.sequence, 6);

    await assert.rejects(store.resume("s1", { checkpointId: "missing" }), isSessionErrorWith("not-found"));
    await assert.rejects(store.resume("s1", { fromSequence: -1 }), isSessionErrorWith("invalid-options"));
    await assert.rejects(store.resume("missing"), isSessionErrorWith("not-found"));
  });

  it("resumes with no checkpoints from sequence 0", async () => {
    const store = new InMemorySessionStore();
    await store.create({ id: "fresh" });
    const result = await store.resume("fresh");
    assert.equal(result.session.status, "active");
    assert.equal(result.checkpoint, undefined);
    assert.deepEqual(result.messages, []);
    assert.equal(result.nextSequence, 1);
    await store.appendMessage("fresh", { role: "assistant", content: "first" });
    const after = await store.resume("fresh");
    assert.deepEqual(after.messages.map((m) => m.content), ["first"]);
    assert.equal(after.nextSequence, 2);
  });

  it("isolates sessions from each other", async () => {
    const store = new InMemorySessionStore();
    await store.create({ id: "a" });
    await store.create({ id: "b" });
    await store.appendMessage("a", { role: "user", content: "a-1" });
    await store.appendMessage("b", { role: "user", content: "b-1" });
    await store.appendMessage("a", { role: "user", content: "a-2" });
    await store.appendMessage("b", { role: "user", content: "b-2" });

    const messagesA = await store.messages("a");
    const messagesB = await store.messages("b");
    assert.deepEqual(messagesA.map((m) => m.content), ["a-1", "a-2"]);
    assert.deepEqual(messagesB.map((m) => m.content), ["b-1", "b-2"]);
    // Sequences are per session; both start at 1.
    assert.deepEqual(messagesA.map((m) => m.sequence), [1, 2]);
    assert.deepEqual(messagesB.map((m) => m.sequence), [1, 2]);
    assert.equal(messagesA.every((m) => m.sessionId === "a"), true);
    assert.equal(messagesB.every((m) => m.sessionId === "b"), true);

    await store.saveCheckpoint(checkpointOf("a", "cp-a", 1));
    await assert.rejects(store.resume("b", { checkpointId: "cp-a" }), isSessionErrorWith("not-found"));
    const resumeB = await store.resume("b");
    assert.equal(resumeB.checkpoint, undefined);
    assert.deepEqual(resumeB.messages.map((m) => m.content), ["b-1", "b-2"]);
    assert.deepEqual(await store.listCheckpoints("b"), []);

    // The same checkpoint id can exist independently in another session.
    const cpB = await store.saveCheckpoint(checkpointOf("b", "cp-a", 1));
    assert.equal(cpB.sessionId, "b");
    assert.deepEqual((await store.listCheckpoints("a")).map((c) => c.sessionId), ["a"]);
    assert.deepEqual((await store.listCheckpoints("b")).map((c) => c.sessionId), ["b"]);

    // Deleting one session does not affect the other.
    assert.equal(await store.delete("a"), true);
    await assert.rejects(store.messages("a"), isSessionErrorWith("deleted"));
    assert.deepEqual((await store.messages("b")).map((m) => m.content), ["b-1", "b-2"]);
  });

  it("keeps baseline descriptors without status and baseline stores valid", async () => {
    const baselineDescriptor: SessionDescriptor = {
      id: "legacy",
      createdAt: "2026-12-26T00:00:00.000Z",
      updatedAt: "2026-12-26T00:00:00.000Z",
      metadata: {},
    };
    assert.equal(baselineDescriptor.status, undefined);
    const baselineMessage: SessionMessage = {
      id: "m1",
      sessionId: "legacy",
      role: "user",
      content: "hi",
      createdAt: "2026-12-26T00:00:00.000Z",
    };
    assert.equal(baselineMessage.sequence, undefined);

    // A store implementing only the six required SessionStore methods still satisfies the contract.
    const minimalStore: SessionStore = {
      create: () => Promise.resolve(baselineDescriptor),
      get: () => Promise.resolve(baselineDescriptor),
      list: () => Promise.resolve([baselineDescriptor]),
      appendMessage: () => Promise.resolve(baselineMessage),
      messages: () => Promise.resolve([baselineMessage]),
      delete: () => Promise.resolve(false),
    };
    assert.equal(typeof minimalStore.resume, "undefined");
    assert.equal(typeof minimalStore.saveCheckpoint, "undefined");

    const concrete: SessionStore = new InMemorySessionStore();
    assert.equal(typeof concrete.resume, "function");
    assert.equal(typeof concrete.saveCheckpoint, "function");
    assert.equal(typeof concrete.listCheckpoints, "function");
    const created = await concrete.create();
    assert.equal(created.status, "active");
    const appended = await concrete.appendMessage(created.id, { role: "user", content: "hello" });
    assert.equal(appended.sequence, 1);
    const reread = await concrete.get(created.id);
    assert.equal(typeof reread?.updatedAt, "string");
  });
});
