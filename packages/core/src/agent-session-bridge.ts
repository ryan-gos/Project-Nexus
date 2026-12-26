import {
  SessionError,
  SessionEventTypes,
  createId,
  type EventOptions,
  type EventPublisher,
  type ResumeOptions,
  type ResumeResult,
  type SessionArchivedEventPayload,
  type SessionCheckpoint,
  type SessionCheckpointSavedEventPayload,
  type SessionDescriptor,
  type SessionEventType,
  type SessionMessage,
  type SessionMessageAppendedEventPayload,
  type SessionResumedEventPayload,
  type SessionRole,
  type SessionStore,
} from "@nexus/contracts";

/** Dependencies for AgentSessionBridge; only a SessionStore is required. */
export interface AgentSessionBridgeOptions {
  store: SessionStore;
  /** Optional event publisher (structural: kernel.events / EventBus). Emission is best-effort. */
  events?: EventPublisher;
  /** Clock override for deterministic checkpoint timestamps (defaults to ISO now). */
  now?: () => string;
}

/** Input for {@link AgentSessionBridge.beginRun}. */
export interface BeginRunInput {
  runId: string;
  content: string;
  /** Defaults to `runId` so message and event correlation follow the run. */
  correlationId?: string;
  /** Defaults to `"user"`. */
  role?: SessionRole;
  metadata?: Record<string, unknown>;
  causationId?: string;
  eventId?: string;
}

/** Optional lifecycle methods concrete stores (for example InMemorySessionStore) may expose. */
interface ArchivableSessionStore {
  archive?(sessionId: string): Promise<SessionDescriptor>;
  restore?(sessionId: string): Promise<SessionDescriptor>;
}

function unsupportedCapability(sessionId: string, operation: string): SessionError {
  return new SessionError(`SessionStore does not support ${operation} for session "${sessionId}"`, {
    details: { sessionId, operation, category: "invalid-options" },
  });
}

/**
 * Hands an agent run off to a session: appends run messages, saves checkpoints, resumes and
 * archives sessions through the SessionStore contract only, emitting the reserved
 * `nexus.session.*` domain events (Wave 02-D).
 *
 * Guarantees:
 * - Depends on the SessionStore contract only (never on InMemorySessionStore/SqliteSessionStore).
 * - Store failures propagate unchanged as SessionError subclasses; no partial swallowing.
 * - Event emission is best-effort: a throwing/rejecting EventPublisher never fails a store
 *   operation that has already committed, and handler errors are isolated by the EventBus.
 * - Optional store capabilities (saveCheckpoint/resume/archive/restore) are detected
 *   structurally; calling one a store lacks rejects with SessionError category `invalid-options`.
 */
export class AgentSessionBridge {
  private readonly store: SessionStore;
  private readonly events?: EventPublisher;
  private readonly now: () => string;

  constructor(options: AgentSessionBridgeOptions) {
    if (
      typeof options !== "object" ||
      options === null ||
      typeof options.store !== "object" ||
      options.store === null ||
      typeof options.store.appendMessage !== "function" ||
      typeof options.store.messages !== "function"
    ) {
      throw new SessionError("AgentSessionBridge requires a SessionStore", {
        details: { category: "invalid-options" },
      });
    }
    this.store = options.store;
    this.events = options.events;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  /**
   * Appends a run message (default role `user`) carrying `runId` and `correlationId`
   * (defaults to `runId`) and emits `nexus.session.message.appended`.
   */
  async beginRun(sessionId: string, input: BeginRunInput): Promise<SessionMessage> {
    if (typeof input?.runId !== "string" || input.runId.trim().length === 0) {
      throw new SessionError("beginRun requires a non-empty runId", {
        details: { sessionId, category: "invalid-options" },
      });
    }
    if (typeof input.content !== "string") {
      throw new SessionError("beginRun requires string content", {
        details: { sessionId, category: "invalid-options" },
      });
    }
    const correlationId = input.correlationId ?? input.runId;
    const message = await this.store.appendMessage(sessionId, {
      role: input.role ?? "user",
      content: input.content,
      runId: input.runId,
      correlationId,
      ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
      ...(input.causationId !== undefined ? { causationId: input.causationId } : {}),
      ...(input.eventId !== undefined ? { eventId: input.eventId } : {}),
    });
    const payload: SessionMessageAppendedEventPayload = {
      sessionId: message.sessionId,
      messageId: message.id,
      role: message.role,
      content: message.content,
      createdAt: message.createdAt,
    };
    if (message.sequence !== undefined) payload.sequence = message.sequence;
    if (message.runId !== undefined) payload.runId = message.runId;
    if (message.correlationId !== undefined) payload.correlationId = message.correlationId;
    await this.emitEvent(SessionEventTypes.MessageAppended, payload, message.correlationId ?? correlationId);
    return message;
  }

  /**
   * Saves a checkpoint at the last stored message sequence (0 when the session has no
   * messages) and emits `nexus.session.checkpoint.saved`.
   * Rejects with SessionError category `invalid-options` when the store lacks saveCheckpoint.
   */
  async checkpoint(
    sessionId: string,
    state: Record<string, unknown>,
    metadata?: Record<string, unknown>,
  ): Promise<SessionCheckpoint> {
    const saveCheckpoint = this.store.saveCheckpoint;
    if (typeof saveCheckpoint !== "function") throw unsupportedCapability(sessionId, "saveCheckpoint");
    const messages = await this.store.messages(sessionId);
    let sequence = 0;
    for (const message of messages) {
      if (typeof message.sequence === "number" && message.sequence > sequence) sequence = message.sequence;
    }
    const draft: SessionCheckpoint = {
      id: createId("ckpt"),
      sessionId,
      sequence,
      createdAt: this.now(),
      state,
    };
    if (metadata !== undefined) draft.metadata = metadata;
    const stored = await saveCheckpoint.call(this.store, draft);
    const payload: SessionCheckpointSavedEventPayload = {
      sessionId: stored.sessionId,
      checkpointId: stored.id,
      sequence: stored.sequence,
      createdAt: stored.createdAt,
    };
    await this.emitEvent(SessionEventTypes.CheckpointSaved, payload);
    return stored;
  }

  /**
   * Resumes the session through the store resume() and emits `nexus.session.resumed`
   * with the returned cursor and window size.
   * Rejects with SessionError category `invalid-options` when the store lacks resume.
   */
  async resume(sessionId: string, options: ResumeOptions = {}): Promise<ResumeResult> {
    const resume = this.store.resume;
    if (typeof resume !== "function") throw unsupportedCapability(sessionId, "resume");
    const result = await resume.call(this.store, sessionId, options);
    const payload: SessionResumedEventPayload = {
      sessionId,
      nextSequence: result.nextSequence,
      messageCount: result.messages.length,
    };
    if (result.checkpoint !== undefined) payload.checkpointId = result.checkpoint.id;
    if (options.fromSequence !== undefined) payload.fromSequence = options.fromSequence;
    await this.emitEvent(SessionEventTypes.Resumed, payload);
    return result;
  }

  /**
   * Archives the session through an optional store archive() method and emits
   * `nexus.session.archived`. Rejects with SessionError category `invalid-options` when the
   * store does not expose archive().
   */
  async archive(sessionId: string): Promise<SessionDescriptor> {
    const store = this.store as SessionStore & ArchivableSessionStore;
    if (typeof store.archive !== "function") throw unsupportedCapability(sessionId, "archive");
    const descriptor = await store.archive(sessionId);
    const payload: SessionArchivedEventPayload = {
      sessionId,
      status: descriptor.status ?? "archived",
      updatedAt: descriptor.updatedAt,
    };
    await this.emitEvent(SessionEventTypes.Archived, payload);
    return descriptor;
  }

  /**
   * Restores an archived session through an optional store restore() method.
   * `SessionEventTypes` reserves no "restored" event, so restore emits nothing.
   * Rejects with SessionError category `invalid-options` when the store lacks restore().
   */
  async restore(sessionId: string): Promise<SessionDescriptor> {
    const store = this.store as SessionStore & ArchivableSessionStore;
    if (typeof store.restore !== "function") throw unsupportedCapability(sessionId, "restore");
    return await store.restore(sessionId);
  }

  /** Best-effort event emission: publisher failures never fail an already-committed store op. */
  private async emitEvent<T>(type: SessionEventType, payload: T, correlationId?: string): Promise<void> {
    const events = this.events;
    if (events === undefined) return;
    const options: EventOptions = {};
    if (correlationId !== undefined) options.correlationId = correlationId;
    try {
      await events.emit(type, payload, options);
    } catch {
      // Event delivery is best-effort; store state has already been committed.
    }
  }
}
