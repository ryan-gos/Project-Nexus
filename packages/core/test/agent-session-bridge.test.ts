import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CONTRACT_VERSION,
  ErrorCodes,
  SessionError,
  SessionEventTypes,
  type EventOptions,
  type EventPublisher,
  type NexusEvent,
  type SessionStore,
} from "@nexus/contracts";
import { AgentSessionBridge, EventBus, InMemorySessionStore } from "@nexus/core";

interface RecordedEvent {
  type: string;
  payload: unknown;
  options?: EventOptions;
}

class RecordingPublisher implements EventPublisher {
  readonly events: RecordedEvent[] = [];
  failOn: string | undefined;

  async emit<T = unknown>(
    type: string,
    payload: T,
    options: EventOptions = {},
  ): Promise<NexusEvent<T>> {
    this.events.push({ type, payload, options });
    if (this.failOn === type) throw new Error("publisher failed for " + type);
    const event: NexusEvent<T> = {
      id: "evt-" + String(this.events.length),
      type,
      source: "test",
      timestamp: new Date().toISOString(),
      contractVersion: CONTRACT_VERSION,
      payload,
    };
    if (options.correlationId !== undefined) event.correlationId = options.correlationId;
    if (options.causationId !== undefined) event.causationId = options.causationId;
    return event;
  }

  types(): string[] {
    return this.events.map((event) => event.type);
  }

  payload(index: number): Record<string, unknown> {
    const event = this.events[index];
    assert.ok(event !== undefined, "expected recorded event at index " + String(index));
    return event.payload as Record<string, unknown>;
  }
}

function clock(): () => string {
  let counter = 0;
  return () => {
    const stamp = "2026-01-01T00:00:" + String(counter).padStart(2, "0") + ".000Z";
    counter += 1;
    return stamp;
  };
}

function isSessionErrorWith(category: string, pattern?: RegExp): (error: unknown) => boolean {
  return (error: unknown): boolean => {
    assert.ok(error instanceof SessionError, "expected SessionError, got " + String(error));
    assert.equal(error.code, ErrorCodes.SESSION);
    assert.equal(error.details?.category, category);
    if (pattern !== undefined) assert.match(error.message, pattern);
    return true;
  };
}

function minimalStore(inner: InMemorySessionStore): SessionStore {
  return {
    create: (input) => inner.create(input),
    get: (id) => inner.get(id),
    list: () => inner.list(),
    appendMessage: (sessionId, input) => inner.appendMessage(sessionId, input),
    messages: (sessionId) => inner.messages(sessionId),
    delete: (id) => inner.delete(id),
  };
}

describe("AgentSessionBridge beginRun + message events", () => {
  it("appends a user message with runId/correlationId and emits message.appended", async () => {
    const store = new InMemorySessionStore({ now: clock() });
    await store.create({ id: "s-1" });
    const publisher = new RecordingPublisher();
    const bridge = new AgentSessionBridge({ store, events: publisher });

    const message = await bridge.beginRun("s-1", { runId: "run-1", content: "hello" });
    assert.equal(message.sessionId, "s-1");
    assert.equal(message.role, "user");
    assert.equal(message.content, "hello");
    assert.equal(message.sequence, 1);
    assert.equal(message.runId, "run-1");
    assert.equal(message.correlationId, "run-1");

    assert.deepEqual(publisher.types(), [SessionEventTypes.MessageAppended]);
    const payload = publisher.payload(0);
    assert.equal(payload.sessionId, "s-1");
    assert.equal(payload.messageId, message.id);
    assert.equal(payload.role, "user");
    assert.equal(payload.content, "hello");
    assert.equal(payload.sequence, 1);
    assert.equal(payload.runId, "run-1");
    assert.equal(payload.correlationId, "run-1");
    assert.equal(publisher.events[0]?.options?.correlationId, "run-1");

    const stored = await store.messages("s-1");
    assert.equal(stored.length, 1);
    assert.equal(stored[0]?.runId, "run-1");
    assert.equal(stored[0]?.correlationId, "run-1");
  });

  it("accepts assistant role, explicit correlationId, metadata and causation fields", async () => {
    const store = new InMemorySessionStore({ now: clock() });
    await store.create({ id: "s-2" });
    const publisher = new RecordingPublisher();
    const bridge = new AgentSessionBridge({ store, events: publisher });

    const message = await bridge.beginRun("s-2", {
      runId: "run-2",
      correlationId: "corr-x",
      content: "answer",
      role: "assistant",
      metadata: { model: "m" },
      causationId: "cause-1",
      eventId: "event-1",
    });
    assert.equal(message.role, "assistant");
    assert.equal(message.correlationId, "corr-x");
    assert.deepEqual(message.metadata, { model: "m" });
    assert.equal(message.causationId, "cause-1");
    assert.equal(message.eventId, "event-1");
    assert.equal(publisher.payload(0).correlationId, "corr-x");
    assert.equal(publisher.events[0]?.options?.correlationId, "corr-x");
  });

  it("rejects an empty runId with SessionError and propagates store errors", async () => {
    const store = new InMemorySessionStore({ now: clock() });
    await store.create({ id: "s-3" });
    const bridge = new AgentSessionBridge({ store, events: new RecordingPublisher() });
    await assert.rejects(
      bridge.beginRun("s-3", { runId: "  ", content: "x" }),
      isSessionErrorWith("invalid-options", /runId/),
    );
    await assert.rejects(
      bridge.beginRun("missing", { runId: "run-1", content: "x" }),
      isSessionErrorWith("not-found"),
    );
  });
});

describe("AgentSessionBridge checkpoint, resume, archive", () => {
  it("saves a checkpoint at the last message sequence and emits checkpoint.saved", async () => {
    const now = clock();
    const store = new InMemorySessionStore({ now });
    await store.create({ id: "s-4" });
    const publisher = new RecordingPublisher();
    const bridge = new AgentSessionBridge({ store, events: publisher, now });
    await bridge.beginRun("s-4", { runId: "run-1", content: "one" });
    await bridge.beginRun("s-4", { runId: "run-1", content: "two" });

    const checkpoint = await bridge.checkpoint("s-4", { turn: 2 }, { note: "mid" });
    assert.equal(checkpoint.sessionId, "s-4");
    assert.equal(checkpoint.sequence, 2);
    assert.match(checkpoint.id, /^ckpt_/);
    assert.match(checkpoint.createdAt, /^2026-01-01T00:00:/);
    assert.deepEqual(checkpoint.state, { turn: 2 });
    assert.deepEqual(checkpoint.metadata, { note: "mid" });

    assert.deepEqual(publisher.types(), [
      SessionEventTypes.MessageAppended,
      SessionEventTypes.MessageAppended,
      SessionEventTypes.CheckpointSaved,
    ]);
    const payload = publisher.payload(2);
    assert.equal(payload.sessionId, "s-4");
    assert.equal(payload.checkpointId, checkpoint.id);
    assert.equal(payload.sequence, 2);
    assert.equal(payload.createdAt, checkpoint.createdAt);

    const stored = await store.listCheckpoints("s-4");
    assert.equal(stored.length, 1);
    assert.equal(stored[0]?.id, checkpoint.id);
  });

  it("saves sequence 0 for an empty session", async () => {
    const store = new InMemorySessionStore({ now: clock() });
    await store.create({ id: "s-empty" });
    const publisher = new RecordingPublisher();
    const bridge = new AgentSessionBridge({ store, events: publisher });
    const checkpoint = await bridge.checkpoint("s-empty", { empty: true });
    assert.equal(checkpoint.sequence, 0);
    assert.equal(publisher.payload(0).sequence, 0);
  });

  it("resumes with the latest cursor, emits resumed and returns the message window", async () => {
    const store = new InMemorySessionStore({ now: clock() });
    await store.create({ id: "s-5" });
    const publisher = new RecordingPublisher();
    const bridge = new AgentSessionBridge({ store, events: publisher });
    await bridge.beginRun("s-5", { runId: "run-1", content: "one" });
    await bridge.beginRun("s-5", { runId: "run-1", content: "two" });
    const checkpoint = await bridge.checkpoint("s-5", { turn: 2 });
    await bridge.beginRun("s-5", { runId: "run-1", content: "three" });

    const resumed = await bridge.resume("s-5");
    assert.equal(resumed.checkpoint?.id, checkpoint.id);
    assert.equal(resumed.nextSequence, 4);
    assert.deepEqual(
      resumed.messages.map((message) => message.content),
      ["three"],
    );
    assert.equal(publisher.types().at(-1), SessionEventTypes.Resumed);
    const last = publisher.payload(publisher.events.length - 1);
    assert.equal(last.sessionId, "s-5");
    assert.equal(last.checkpointId, checkpoint.id);
    assert.equal(last.nextSequence, 4);
    assert.equal(last.messageCount, 1);

    const explicit = await bridge.resume("s-5", { fromSequence: 1 });
    assert.deepEqual(
      explicit.messages.map((message) => message.content),
      ["two", "three"],
    );
    const explicitPayload = publisher.payload(publisher.events.length - 1);
    assert.equal(explicitPayload.fromSequence, 1);
    assert.equal(explicitPayload.messageCount, 2);
    assert.equal(explicitPayload.nextSequence, 4);
  });

  it("archives through the store archive() and emits archived; restore emits nothing", async () => {
    const store = new InMemorySessionStore({ now: clock() });
    await store.create({ id: "s-6" });
    const publisher = new RecordingPublisher();
    const bridge = new AgentSessionBridge({ store, events: publisher });

    const archived = await bridge.archive("s-6");
    assert.equal(archived.status, "archived");
    assert.deepEqual(publisher.types(), [SessionEventTypes.Archived]);
    const payload = publisher.payload(0);
    assert.equal(payload.sessionId, "s-6");
    assert.equal(payload.status, "archived");
    assert.equal(payload.updatedAt, archived.updatedAt);
    assert.equal((await store.get("s-6"))?.status, "archived");

    const restored = await bridge.restore("s-6");
    assert.equal(restored.status, "active");
    assert.equal((await store.get("s-6"))?.status, "active");
    assert.equal(publisher.events.length, 1, "restore emits no event (no reserved event name)");
  });

  it("isolates failing event publishers and throwing EventBus handlers from store operations", async () => {
    const store = new InMemorySessionStore({ now: clock() });
    await store.create({ id: "s-7" });
    const failing = new RecordingPublisher();
    failing.failOn = SessionEventTypes.MessageAppended;
    const bridge = new AgentSessionBridge({ store, events: failing });
    const message = await bridge.beginRun("s-7", { runId: "run-1", content: "kept" });
    assert.equal(message.content, "kept");
    assert.equal((await store.messages("s-7")).length, 1);

    failing.failOn = SessionEventTypes.CheckpointSaved;
    const checkpoint = await bridge.checkpoint("s-7", { turn: 1 });
    assert.equal(checkpoint.sequence, 1);
    failing.failOn = SessionEventTypes.Resumed;
    const resumed = await bridge.resume("s-7");
    assert.equal(resumed.messages.length, 0);
    failing.failOn = SessionEventTypes.Archived;
    const archived = await bridge.archive("s-7");
    assert.equal(archived.status, "archived");

    const bus = new EventBus();
    bus.on(SessionEventTypes.MessageAppended, () => {
      throw new Error("handler boom");
    });
    await store.create({ id: "s-8" });
    const busBridge = new AgentSessionBridge({ store, events: bus });
    const busMessage = await busBridge.beginRun("s-8", { runId: "run-2", content: "still kept" });
    assert.equal(busMessage.content, "still kept");
  });

  it("works with a SessionStore lacking optional methods and throws clear SessionError", async () => {
    const inner = new InMemorySessionStore({ now: clock() });
    const store = minimalStore(inner);
    await store.create({ id: "s-9" });
    const publisher = new RecordingPublisher();
    const bridge = new AgentSessionBridge({ store, events: publisher });

    const message = await bridge.beginRun("s-9", { runId: "run-1", content: "works" });
    assert.equal(message.sequence, 1);
    assert.deepEqual(publisher.types(), [SessionEventTypes.MessageAppended]);

    await assert.rejects(
      bridge.checkpoint("s-9", { turn: 1 }),
      isSessionErrorWith("invalid-options", /saveCheckpoint/),
    );
    await assert.rejects(bridge.resume("s-9"), isSessionErrorWith("invalid-options", /resume/));
    await assert.rejects(bridge.archive("s-9"), isSessionErrorWith("invalid-options", /archive/));
    await assert.rejects(bridge.restore("s-9"), isSessionErrorWith("invalid-options", /restore/));
  });

  it("requires a SessionStore in the constructor", () => {
    assert.throws(
      () => new AgentSessionBridge({ store: undefined as unknown as SessionStore }),
      isSessionErrorWith("invalid-options", /SessionStore/),
    );
  });

  it("exposes the exact reserved session event names it emits", () => {
    assert.equal(SessionEventTypes.MessageAppended, "nexus.session.message.appended");
    assert.equal(SessionEventTypes.CheckpointSaved, "nexus.session.checkpoint.saved");
    assert.equal(SessionEventTypes.Resumed, "nexus.session.resumed");
    assert.equal(SessionEventTypes.Archived, "nexus.session.archived");
  });
});
