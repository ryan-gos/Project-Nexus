import {
  createId,
  SessionError,
  SessionRoles,
  SessionStatuses,
  type AppendMessageInput,
  type CreateSessionInput,
  type ResumeOptions,
  type ResumeResult,
  type SessionCheckpoint,
  type SessionDescriptor,
  type SessionMessage,
  type SessionStatus,
  type SessionStore,
} from "@nexus/contracts";

/** Allowed session lifecycle transitions. `deleted` is terminal. */
export const SessionStateTransitions: Readonly<Record<SessionStatus, readonly SessionStatus[]>> = {
  active: ["archived", "deleted"],
  archived: ["active", "deleted"],
  deleted: [],
};

export function isSessionStatus(value: unknown): value is SessionStatus {
  return typeof value === "string" && (SessionStatuses as readonly string[]).includes(value);
}

/**
 * Asserts that `from -> to` is a legal session lifecycle transition.
 * Throws `SessionError` (category `invalid-transition`) for unknown states and illegal edges.
 */
export function assertSessionTransition(from: SessionStatus, to: SessionStatus): void {
  if (!isSessionStatus(from) || !isSessionStatus(to)) {
    throw new SessionError(`Unknown session state in transition "${String(from)}" -> "${String(to)}"`, {
      details: { from, to, category: "invalid-transition" },
    });
  }
  if (!SessionStateTransitions[from].includes(to)) {
    throw new SessionError(`Invalid session state transition: "${from}" -> "${to}"`, {
      details: { from, to, category: "invalid-transition" },
    });
  }
}

/** Small mutable state holder that enforces the session lifecycle transition table. */
export class SessionStateMachine {
  private current: SessionStatus;

  constructor(initial: SessionStatus = "active") {
    if (!isSessionStatus(initial)) {
      throw new SessionError(`Unknown session status: "${String(initial)}"`, {
        details: { from: initial, to: initial, category: "invalid-transition" },
      });
    }
    this.current = initial;
  }

  get state(): SessionStatus {
    return this.current;
  }

  canTransition(to: SessionStatus): boolean {
    return isSessionStatus(to) && SessionStateTransitions[this.current].includes(to);
  }

  transition(to: SessionStatus): SessionStatus {
    assertSessionTransition(this.current, to);
    this.current = to;
    return this.current;
  }
}

interface SessionRecord {
  descriptor: SessionDescriptor;
  messages: SessionMessage[];
  checkpoints: SessionCheckpoint[];
  nextSequence: number;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export interface InMemorySessionStoreOptions {
  /** Clock override for deterministic timestamps (defaults to `new Date().toISOString()`). */
  now?: () => string;
}

/**
 * Minimal runnable in-memory session store with lifecycle, monotonic message sequencing,
 * checkpoints, resume and per-session isolation.
 *
 * Semantics (documented in docs/architecture/contracts.md §6):
 * - `create` generates a UUID when no id is supplied and starts with status `active`.
 * - `list` returns non-deleted sessions (active and archived) in insertion order.
 * - `delete` soft-deletes (status `deleted`) and returns `true` only for a live session.
 * - `get` returns the descriptor for any stored session, including a deleted one.
 * - `archive`/`restore` move between `active` and `archived`; `deleted` is terminal.
 * - `appendMessage`/`messages`/`saveCheckpoint`/`listCheckpoints`/`resume` reject missing
 *   sessions (`not-found`) and deleted sessions (`deleted`) with `SessionError`.
 * - Message sequences are per-session, start at 1 and increase by 1 per append.
 * - Stored messages, checkpoints and descriptors are deep-cloned on write and read so caller
 *   mutation cannot corrupt the store.
 */
export class InMemorySessionStore implements SessionStore {
  private readonly records = new Map<string, SessionRecord>();
  private readonly now: () => string;

  constructor(options: InMemorySessionStoreOptions = {}) {
    const clock = options.now;
    this.now = clock ?? (() => new Date().toISOString());
  }

  async create(input: CreateSessionInput = {}): Promise<SessionDescriptor> {
    const id = input.id ?? createId();
    if (typeof id !== "string" || id.trim().length === 0) {
      throw new SessionError("Session id must not be empty", { details: { category: "invalid-session" } });
    }
    if (this.records.has(id)) {
      throw new SessionError(`Session "${id}" already exists`, {
        details: { sessionId: id, category: "conflict" },
      });
    }
    const timestamp = this.now();
    const descriptor: SessionDescriptor = {
      id,
      createdAt: timestamp,
      updatedAt: timestamp,
      status: "active",
      metadata: clone(input.metadata ?? {}),
    };
    if (input.title !== undefined) descriptor.title = input.title;
    if (input.agentId !== undefined) descriptor.agentId = input.agentId;
    if (input.providerId !== undefined) descriptor.providerId = input.providerId;
    this.records.set(id, { descriptor, messages: [], checkpoints: [], nextSequence: 1 });
    return clone(descriptor);
  }

  async get(id: string): Promise<SessionDescriptor | undefined> {
    const record = this.records.get(id);
    return record === undefined ? undefined : clone(record.descriptor);
  }

  async list(): Promise<SessionDescriptor[]> {
    const result: SessionDescriptor[] = [];
    for (const record of this.records.values()) {
      if (record.descriptor.status === "deleted") continue;
      result.push(clone(record.descriptor));
    }
    return result;
  }

  async appendMessage(sessionId: string, input: AppendMessageInput): Promise<SessionMessage> {
    const record = this.requireRecord(sessionId);
    if (!(SessionRoles as readonly string[]).includes(input.role)) {
      throw new SessionError(`Invalid session role: "${String(input.role)}"`, {
        details: { sessionId, category: "invalid-message" },
      });
    }
    if (typeof input.content !== "string") {
      throw new SessionError("Session message content must be a string", {
        details: { sessionId, category: "invalid-message" },
      });
    }
    const timestamp = this.now();
    const message: SessionMessage = {
      id: createId(),
      sessionId,
      role: input.role,
      content: input.content,
      createdAt: timestamp,
      sequence: record.nextSequence,
    };
    record.nextSequence += 1;
    if (input.metadata !== undefined) message.metadata = clone(input.metadata);
    if (input.runId !== undefined) message.runId = input.runId;
    if (input.correlationId !== undefined) message.correlationId = input.correlationId;
    if (input.causationId !== undefined) message.causationId = input.causationId;
    if (input.eventId !== undefined) message.eventId = input.eventId;
    record.messages.push(clone(message));
    record.descriptor.updatedAt = timestamp;
    return clone(message);
  }

  async messages(sessionId: string): Promise<SessionMessage[]> {
    const record = this.requireRecord(sessionId);
    return this.sortedMessages(record);
  }

  async delete(id: string): Promise<boolean> {
    const record = this.records.get(id);
    if (record === undefined) return false;
    const current = record.descriptor.status ?? "active";
    if (current === "deleted") return false;
    assertSessionTransition(current, "deleted");
    record.descriptor.status = "deleted";
    record.descriptor.updatedAt = this.now();
    return true;
  }

  async archive(sessionId: string): Promise<SessionDescriptor> {
    return this.transition(sessionId, "archived");
  }

  async restore(sessionId: string): Promise<SessionDescriptor> {
    return this.transition(sessionId, "active");
  }

  async saveCheckpoint(checkpoint: SessionCheckpoint): Promise<SessionCheckpoint> {
    if (!isPlainObject(checkpoint)) {
      throw new SessionError("Checkpoint must be an object", { details: { category: "invalid-checkpoint" } });
    }
    const sessionId = checkpoint.sessionId;
    const record = this.requireRecord(sessionId);
    if (typeof checkpoint.id !== "string" || checkpoint.id.trim().length === 0) {
      throw new SessionError("Checkpoint id must not be empty", {
        details: { sessionId, category: "invalid-checkpoint" },
      });
    }
    if (record.checkpoints.some((existing) => existing.id === checkpoint.id)) {
      throw new SessionError(`Checkpoint "${checkpoint.id}" already exists in session "${sessionId}"`, {
        details: { sessionId, checkpointId: checkpoint.id, category: "conflict" },
      });
    }
    if (!Number.isInteger(checkpoint.sequence) || checkpoint.sequence < 0) {
      throw new SessionError("Checkpoint sequence must be a non-negative integer", {
        details: { sessionId, checkpointId: checkpoint.id, category: "invalid-checkpoint" },
      });
    }
    const latest = this.latestCheckpoint(record);
    if (latest !== undefined && checkpoint.sequence < latest.sequence) {
      throw new SessionError(
        `Checkpoint sequence ${checkpoint.sequence} is lower than the latest checkpoint sequence ${latest.sequence}`,
        {
          details: {
            sessionId,
            checkpointId: checkpoint.id,
            category: "invalid-checkpoint",
            latestSequence: latest.sequence,
          },
        },
      );
    }
    if (!isPlainObject(checkpoint.state)) {
      throw new SessionError("Checkpoint state must be a plain object", {
        details: { sessionId, checkpointId: checkpoint.id, category: "invalid-checkpoint" },
      });
    }
    if (typeof checkpoint.createdAt !== "string" || checkpoint.createdAt.length === 0) {
      throw new SessionError("Checkpoint createdAt must be a non-empty timestamp string", {
        details: { sessionId, checkpointId: checkpoint.id, category: "invalid-checkpoint" },
      });
    }
    let stateCopy: Record<string, unknown>;
    try {
      stateCopy = clone(checkpoint.state);
    } catch (error) {
      throw new SessionError("Checkpoint state must be structurally cloneable data", {
        details: { sessionId, checkpointId: checkpoint.id, category: "invalid-checkpoint" },
        cause: error,
      });
    }
    const stored: SessionCheckpoint = {
      id: checkpoint.id,
      sessionId,
      sequence: checkpoint.sequence,
      createdAt: checkpoint.createdAt,
      state: stateCopy,
    };
    if (checkpoint.metadata !== undefined) stored.metadata = clone(checkpoint.metadata);
    record.checkpoints.push(stored);
    return clone(stored);
  }

  async listCheckpoints(sessionId: string): Promise<SessionCheckpoint[]> {
    const record = this.requireRecord(sessionId);
    return [...record.checkpoints]
      .sort((left, right) => left.sequence - right.sequence)
      .map((checkpoint) => clone(checkpoint));
  }

  async resume(sessionId: string, options: ResumeOptions = {}): Promise<ResumeResult> {
    const record = this.requireRecord(sessionId);
    let checkpoint: SessionCheckpoint | undefined;
    if (options.checkpointId !== undefined) {
      checkpoint = record.checkpoints.find((candidate) => candidate.id === options.checkpointId);
      if (checkpoint === undefined) {
        throw new SessionError(`Checkpoint "${options.checkpointId}" was not found in session "${sessionId}"`, {
          details: { sessionId, checkpointId: options.checkpointId, category: "not-found" },
        });
      }
    } else {
      checkpoint = this.latestCheckpoint(record);
    }
    let fromSequence = checkpoint?.sequence ?? 0;
    if (options.fromSequence !== undefined) {
      if (!Number.isInteger(options.fromSequence) || options.fromSequence < 0) {
        throw new SessionError("Resume fromSequence must be a non-negative integer", {
          details: { sessionId, category: "invalid-options" },
        });
      }
      fromSequence = options.fromSequence;
    }
    const messages = [...record.messages]
      .filter((message) => (message.sequence ?? 0) > fromSequence)
      .sort((left, right) => (left.sequence ?? 0) - (right.sequence ?? 0))
      .map((message) => clone(message));
    const result: ResumeResult = {
      session: clone(record.descriptor),
      messages,
      nextSequence: record.nextSequence,
    };
    if (checkpoint !== undefined) result.checkpoint = clone(checkpoint);
    return result;
  }

  private requireRecord(sessionId: string): SessionRecord {
    const record = this.records.get(sessionId);
    if (record === undefined) {
      throw new SessionError(`Session "${sessionId}" was not found`, {
        details: { sessionId, category: "not-found" },
      });
    }
    if (record.descriptor.status === "deleted") {
      throw new SessionError(`Session "${sessionId}" is deleted`, {
        details: { sessionId, category: "deleted" },
      });
    }
    return record;
  }

  private transition(sessionId: string, to: SessionStatus): SessionDescriptor {
    const record = this.requireRecord(sessionId);
    const from = record.descriptor.status ?? "active";
    assertSessionTransition(from, to);
    record.descriptor.status = to;
    record.descriptor.updatedAt = this.now();
    return clone(record.descriptor);
  }

  private sortedMessages(record: SessionRecord): SessionMessage[] {
    return [...record.messages]
      .sort((left, right) => (left.sequence ?? 0) - (right.sequence ?? 0))
      .map((message) => clone(message));
  }

  private latestCheckpoint(record: SessionRecord): SessionCheckpoint | undefined {
    let latest: SessionCheckpoint | undefined;
    for (const checkpoint of record.checkpoints) {
      if (latest === undefined || checkpoint.sequence >= latest.sequence) latest = checkpoint;
    }
    return latest;
  }
}
