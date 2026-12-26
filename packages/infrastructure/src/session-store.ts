import {
  ConflictError,
  SessionError,
  SessionRoles,
  SessionStatuses,
  ValidationError,
  createId,
  type AppendMessageInput,
  type CreateSessionInput,
  type ResumeOptions,
  type ResumeResult,
  type SessionCheckpoint,
  type SessionDescriptor,
  type SessionMessage,
  type SessionRole,
  type SessionStatus,
  type SessionStore,
} from "@nexus/contracts";
import type { Database } from "./database.js";

/** Allowed session lifecycle transitions (mirrors InMemorySessionStore / ADR-015). */
const SESSION_TRANSITIONS: Readonly<Record<SessionStatus, readonly SessionStatus[]>> = {
  active: ["archived", "deleted"],
  archived: ["active", "deleted"],
  deleted: [],
};

const SESSION_COLUMNS =
  "id, title, agent_id, provider_id, status, created_at, updated_at, metadata, revision";
const MESSAGE_COLUMNS =
  "id, session_id, role, content, created_at, sequence, run_id, correlation_id, causation_id, event_id, metadata";
const CHECKPOINT_COLUMNS = "id, session_id, sequence, created_at, state, metadata";

export interface SqliteSessionStoreOptions {
  /** Clock override for deterministic timestamps (defaults to `new Date().toISOString()`). */
  now?: () => string;
  /**
   * Optional SQLite busy timeout in milliseconds applied via `PRAGMA busy_timeout` before the
   * first store operation (default: leave the connection setting untouched, i.e. 0 unless the
   * database was opened with `SqliteDatabase({ busyTimeoutMs })`).
   */
  busyTimeoutMs?: number;
  /**
   * Number of additional attempts when an operation fails with a SQLite busy/locked error
   * (default 0: fail immediately with `persistence-failed`, preserving Wave 02-C behavior).
   */
  retries?: number;
  /** Delay in milliseconds between busy retries (default 10; only used when `retries > 0`). */
  retryDelayMs?: number;
}

interface SessionRow {
  [key: string]: unknown;
  id: string;
  title: string | null;
  agent_id: string | null;
  provider_id: string | null;
  status: string;
  created_at: string;
  updated_at: string;
  metadata: string;
  revision: number;
}

interface MessageRow {
  [key: string]: unknown;
  id: string;
  session_id: string;
  role: string;
  content: string;
  created_at: string;
  sequence: number;
  run_id: string | null;
  correlation_id: string | null;
  causation_id: string | null;
  event_id: string | null;
  metadata: string | null;
}

interface CheckpointRow {
  [key: string]: unknown;
  id: string;
  session_id: string;
  sequence: number;
  created_at: string;
  state: string;
  metadata: string | null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isSessionStatus(value: unknown): value is SessionStatus {
  return typeof value === "string" && (SessionStatuses as readonly string[]).includes(value);
}

function assertTransition(from: SessionStatus, to: SessionStatus): void {
  if (!isSessionStatus(from) || !isSessionStatus(to)) {
    throw new SessionError(`Unknown session state in transition "${String(from)}" -> "${String(to)}"`, {
      details: { from, to, category: "invalid-transition" },
    });
  }
  if (!SESSION_TRANSITIONS[from].includes(to)) {
    throw new SessionError(`Invalid session state transition: "${from}" -> "${to}"`, {
      details: { from, to, category: "invalid-transition" },
    });
  }
}

function assertExpectedRevision(
  sessionId: string,
  actualRevision: number,
  expectedRevision: number | undefined,
): void {
  if (expectedRevision === undefined) return;
  if (typeof expectedRevision !== "number" || !Number.isInteger(expectedRevision) || expectedRevision < 1) {
    throw new SessionError("Expected revision must be a positive integer", {
      details: { sessionId, category: "invalid-options", expectedRevision },
    });
  }
  if (expectedRevision !== actualRevision) {
    throw new ConflictError(
      `Session "${sessionId}" revision conflict: expected ${expectedRevision}, actual ${actualRevision}`,
      { details: { sessionId, expectedRevision, actualRevision } },
    );
  }
}

function requireStoredStatus(value: unknown, sessionId: string): SessionStatus {
  if (!isSessionStatus(value)) {
    throw new SessionError(`Stored session "${sessionId}" has unknown status "${String(value)}"`, {
      details: { sessionId, category: "persistence-failed", operation: "read" },
    });
  }
  return value;
}

/**
 * Serializes a value to JSON text. JSON round-tripping provides the deep-clone semantics
 * (caller mutation after write or of a returned copy cannot affect stored data).
 */
function serializeJson(value: unknown, onFailure: (error: unknown) => SessionError): string {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch (error) {
    throw onFailure(error);
  }
  if (typeof serialized !== "string") {
    throw onFailure(new TypeError("Value is not JSON-serializable"));
  }
  return serialized;
}

function parseStoredJson(text: string, label: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new SessionError(`Stored ${label} is not valid JSON`, {
      cause: error,
      details: { category: "persistence-failed", operation: "read" },
    });
  }
}

function parseStoredMetadata(text: string, label: string): Record<string, unknown> {
  return parseStoredJson(text, label) as Record<string, unknown>;
}

function parseStoredObject(text: string, label: string): Record<string, unknown> {
  const parsed = parseStoredJson(text, label);
  if (!isPlainObject(parsed)) {
    throw new SessionError(`Stored ${label} is not a JSON object`, {
      details: { category: "persistence-failed", operation: "read" },
    });
  }
  return parsed;
}

function toDescriptor(row: SessionRow): SessionDescriptor {
  const descriptor: SessionDescriptor = {
    id: row.id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    status: requireStoredStatus(row.status, row.id),
    metadata: parseStoredMetadata(row.metadata, "session metadata"),
  };
  if (row.title !== null) descriptor.title = row.title;
  if (row.agent_id !== null) descriptor.agentId = row.agent_id;
  if (row.provider_id !== null) descriptor.providerId = row.provider_id;
  return descriptor;
}

function toMessage(row: MessageRow): SessionMessage {
  if (!(SessionRoles as readonly string[]).includes(row.role)) {
    throw new SessionError(`Stored message "${row.id}" has unknown role "${String(row.role)}"`, {
      details: { sessionId: row.session_id, category: "persistence-failed", operation: "read" },
    });
  }
  const message: SessionMessage = {
    id: row.id,
    sessionId: row.session_id,
    role: row.role as SessionRole,
    content: row.content,
    createdAt: row.created_at,
    sequence: Number(row.sequence),
  };
  if (row.metadata !== null) message.metadata = parseStoredMetadata(row.metadata, "session message metadata");
  if (row.run_id !== null) message.runId = row.run_id;
  if (row.correlation_id !== null) message.correlationId = row.correlation_id;
  if (row.causation_id !== null) message.causationId = row.causation_id;
  if (row.event_id !== null) message.eventId = row.event_id;
  return message;
}

function toCheckpoint(row: CheckpointRow): SessionCheckpoint {
  const checkpoint: SessionCheckpoint = {
    id: row.id,
    sessionId: row.session_id,
    sequence: Number(row.sequence),
    createdAt: row.created_at,
    state: parseStoredObject(row.state, "checkpoint state"),
  };
  if (row.metadata !== null) checkpoint.metadata = parseStoredMetadata(row.metadata, "checkpoint metadata");
  return checkpoint;
}

/**
 * Durable SQLite-backed `SessionStore` over the `Database` abstraction (ADR-018).
 * Behavior matches `InMemorySessionStore` (ADR-015): lifecycle, per-session monotonic
 * message sequences, checkpoints, resume and session isolation.
 *
 * Multi-statement writes run inside `db.transaction` (`BEGIN IMMEDIATE`), so sequence
 * assignment and state changes are atomic per database writer. Driver failures are wrapped
 * in `SessionError` (`NEXUS_SESSION`, category `persistence-failed`) with the original
 * error preserved as `cause`.
 */
export class SqliteSessionStore implements SessionStore {
  private readonly db: Database;
  private readonly now: () => string;
  private readonly busyTimeoutMs: number | undefined;
  private readonly retries: number;
  private readonly retryDelayMs: number;
  private busyTimeoutApplied = false;

  constructor(db: Database, options: SqliteSessionStoreOptions = {}) {
    this.db = db;
    const clock = options.now;
    this.now = clock ?? (() => new Date().toISOString());
    const busyTimeoutMs = options.busyTimeoutMs;
    if (busyTimeoutMs !== undefined && (!Number.isInteger(busyTimeoutMs) || busyTimeoutMs < 0)) {
      throw new ValidationError('SqliteSessionStore option "busyTimeoutMs" must be a non-negative integer', {
        details: { option: "busyTimeoutMs", value: busyTimeoutMs },
      });
    }
    this.busyTimeoutMs = busyTimeoutMs;
    const retries = options.retries;
    if (retries !== undefined && (!Number.isInteger(retries) || retries < 0)) {
      throw new ValidationError('SqliteSessionStore option "retries" must be a non-negative integer', {
        details: { option: "retries", value: retries },
      });
    }
    this.retries = retries ?? 0;
    const retryDelayMs = options.retryDelayMs;
    if (retryDelayMs !== undefined && (!Number.isFinite(retryDelayMs) || retryDelayMs < 0)) {
      throw new ValidationError('SqliteSessionStore option "retryDelayMs" must be a non-negative finite number', {
        details: { option: "retryDelayMs", value: retryDelayMs },
      });
    }
    this.retryDelayMs = retryDelayMs ?? 10;
  }

  async create(input: CreateSessionInput = {}): Promise<SessionDescriptor> {
    return this.guard("create", async () => {
      const id = input.id ?? createId();
      if (typeof id !== "string" || id.trim().length === 0) {
        throw new SessionError("Session id must not be empty", { details: { category: "invalid-session" } });
      }
      const metadataJson = serializeJson(
        input.metadata ?? {},
        (error) =>
          new SessionError("Session metadata must be JSON-serializable data", {
            details: { sessionId: id, category: "invalid-session" },
            cause: error,
          }),
      );
      return this.db.transaction(async (tx) => {
        const existing = await tx.query<{ id: string }>("SELECT id FROM nexus_sessions WHERE id = ?", [id]);
        if (existing.length > 0) {
          throw new SessionError(`Session "${id}" already exists`, {
            details: { sessionId: id, category: "conflict" },
          });
        }
        const timestamp = this.now();
        await tx.run(
          "INSERT INTO nexus_sessions (id, title, agent_id, provider_id, status, created_at, updated_at, metadata, revision) " +
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
          [
            id,
            input.title ?? null,
            input.agentId ?? null,
            input.providerId ?? null,
            "active",
            timestamp,
            timestamp,
            metadataJson,
            1,
          ],
        );
        const descriptor: SessionDescriptor = {
          id,
          createdAt: timestamp,
          updatedAt: timestamp,
          status: "active",
          metadata: parseStoredMetadata(metadataJson, "session metadata"),
        };
        if (input.title !== undefined) descriptor.title = input.title;
        if (input.agentId !== undefined) descriptor.agentId = input.agentId;
        if (input.providerId !== undefined) descriptor.providerId = input.providerId;
        return descriptor;
      });
    });
  }

  async get(id: string): Promise<SessionDescriptor | undefined> {
    return this.guard("get", async () => {
      if (typeof id !== "string") return undefined;
      const rows = await this.db.query<SessionRow>(`SELECT ${SESSION_COLUMNS} FROM nexus_sessions WHERE id = ?`, [
        id,
      ]);
      const row = rows[0];
      return row === undefined ? undefined : toDescriptor(row);
    });
  }

  async list(): Promise<SessionDescriptor[]> {
    return this.guard("list", async () => {
      const rows = await this.db.query<SessionRow>(
        `SELECT ${SESSION_COLUMNS} FROM nexus_sessions WHERE status <> ? ORDER BY seq ASC`,
        ["deleted"],
      );
      return rows.map(toDescriptor);
    });
  }

  async appendMessage(sessionId: string, input: AppendMessageInput): Promise<SessionMessage> {
    return this.guard("appendMessage", async () => {
      return this.db.transaction(async (tx) => {
        const session = await this.requireLive(tx, sessionId);
        const sid = session.id;
        if (!(SessionRoles as readonly string[]).includes(input.role)) {
          throw new SessionError(`Invalid session role: "${String(input.role)}"`, {
            details: { sessionId: sid, category: "invalid-message" },
          });
        }
        if (typeof input.content !== "string") {
          throw new SessionError("Session message content must be a string", {
            details: { sessionId: sid, category: "invalid-message" },
          });
        }
        const hasMetadata = input.metadata !== undefined;
        const metadataJson = hasMetadata
          ? serializeJson(
              input.metadata,
              (error) =>
                new SessionError("Session message metadata must be JSON-serializable data", {
                  details: { sessionId: sid, category: "invalid-message" },
                  cause: error,
                }),
            )
          : null;
        const nextRows = await tx.query<{ next: number }>(
          "SELECT COALESCE(MAX(sequence), 0) + 1 AS next FROM nexus_session_messages WHERE session_id = ?",
          [sid],
        );
        const sequence = Number(nextRows[0]?.next ?? 1);
        const timestamp = this.now();
        const messageId = createId();
        await tx.run(
          "INSERT INTO nexus_session_messages " +
            "(session_id, sequence, id, role, content, created_at, run_id, correlation_id, causation_id, event_id, metadata) " +
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          [
            sid,
            sequence,
            messageId,
            input.role,
            input.content,
            timestamp,
            input.runId ?? null,
            input.correlationId ?? null,
            input.causationId ?? null,
            input.eventId ?? null,
            metadataJson,
          ],
        );
        await tx.run("UPDATE nexus_sessions SET updated_at = ?, revision = revision + 1 WHERE id = ?", [
          timestamp,
          sid,
        ]);
        const message: SessionMessage = {
          id: messageId,
          sessionId: sid,
          role: input.role,
          content: input.content,
          createdAt: timestamp,
          sequence,
        };
        if (hasMetadata && metadataJson !== null) {
          message.metadata = parseStoredMetadata(metadataJson, "session message metadata");
        }
        if (input.runId !== undefined) message.runId = input.runId;
        if (input.correlationId !== undefined) message.correlationId = input.correlationId;
        if (input.causationId !== undefined) message.causationId = input.causationId;
        if (input.eventId !== undefined) message.eventId = input.eventId;
        return message;
      });
    });
  }

  async messages(sessionId: string): Promise<SessionMessage[]> {
    return this.guard("messages", async () => {
      const session = await this.requireLive(this.db, sessionId);
      const rows = await this.db.query<MessageRow>(
        `SELECT ${MESSAGE_COLUMNS} FROM nexus_session_messages WHERE session_id = ? ORDER BY sequence ASC`,
        [session.id],
      );
      return rows.map(toMessage);
    });
  }

  async delete(id: string): Promise<boolean> {
    return this.guard("delete", async () => {
      if (typeof id !== "string") return false;
      return this.db.transaction(async (tx) => {
        const rows = await tx.query<{ status: string }>("SELECT status FROM nexus_sessions WHERE id = ?", [id]);
        const row = rows[0];
        if (row === undefined) return false;
        if (row.status === "deleted") return false;
        const from = requireStoredStatus(row.status, id);
        assertTransition(from, "deleted");
        const timestamp = this.now();
        await tx.run(
          "UPDATE nexus_sessions SET status = ?, updated_at = ?, revision = revision + 1 WHERE id = ?",
          ["deleted", timestamp, id],
        );
        return true;
      });
    });
  }

  /** Current optimistic-concurrency revision of a live session (ADR-032). */
  async revision(sessionId: string): Promise<number> {
    return this.guard("revision", async () => {
      const row = await this.requireLive(this.db, sessionId);
      return Number(row.revision);
    });
  }

  async archive(
    sessionId: string,
    options: { expectedRevision?: number } = {},
  ): Promise<SessionDescriptor> {
    return this.transition(sessionId, "archived", "archive", options);
  }

  async restore(sessionId: string, options: { expectedRevision?: number } = {}): Promise<SessionDescriptor> {
    return this.transition(sessionId, "active", "restore", options);
  }

  /**
   * Explicit status transition with optional optimistic concurrency check. Returns the new
   * revision and status. Deleted sessions reject with SessionError `deleted`; a stale
   * `expectedRevision` rejects with ConflictError before transition validation.
   */
  async updateStatus(
    sessionId: string,
    status: SessionStatus,
    options: { expectedRevision?: number } = {},
  ): Promise<{ revision: number; status: SessionStatus }> {
    return this.guard("updateStatus", async () => {
      return this.db.transaction(async (tx) => {
        const updated = await this.transitionRow(tx, sessionId, status, options);
        return { revision: Number(updated.revision), status: requireStoredStatus(updated.status, updated.id) };
      });
    });
  }

  async saveCheckpoint(checkpoint: SessionCheckpoint): Promise<SessionCheckpoint> {
    return this.guard("saveCheckpoint", async () => {
      if (!isPlainObject(checkpoint)) {
        throw new SessionError("Checkpoint must be an object", {
          details: { category: "invalid-checkpoint" },
        });
      }
      const candidate = checkpoint as unknown as Record<string, unknown>;
      return this.db.transaction(async (tx) => {
        const session = await this.requireLive(tx, candidate.sessionId);
        const sessionId = session.id;
        const rawId = candidate.id;
        if (typeof rawId !== "string" || rawId.trim().length === 0) {
          throw new SessionError("Checkpoint id must not be empty", {
            details: { sessionId, category: "invalid-checkpoint" },
          });
        }
        const checkpointId = rawId;
        const duplicate = await tx.query<{ id: string }>(
          "SELECT id FROM nexus_session_checkpoints WHERE session_id = ? AND id = ?",
          [sessionId, checkpointId],
        );
        if (duplicate.length > 0) {
          throw new SessionError(`Checkpoint "${checkpointId}" already exists in session "${sessionId}"`, {
            details: { sessionId, checkpointId, category: "conflict" },
          });
        }
        const sequence: unknown = candidate.sequence;
        if (typeof sequence !== "number" || !Number.isInteger(sequence) || sequence < 0) {
          throw new SessionError("Checkpoint sequence must be a non-negative integer", {
            details: { sessionId, checkpointId, category: "invalid-checkpoint" },
          });
        }
        const latestRows = await tx.query<{ sequence: number }>(
          "SELECT sequence FROM nexus_session_checkpoints WHERE session_id = ? " +
            "ORDER BY sequence DESC, rowid DESC LIMIT 1",
          [sessionId],
        );
        const latest = latestRows[0];
        if (latest !== undefined && sequence < Number(latest.sequence)) {
          const latestSequence = Number(latest.sequence);
          throw new SessionError(
            `Checkpoint sequence ${sequence} is lower than the latest checkpoint sequence ${latestSequence}`,
            {
              details: { sessionId, checkpointId, category: "invalid-checkpoint", latestSequence },
            },
          );
        }
        const state: unknown = candidate.state;
        if (!isPlainObject(state)) {
          throw new SessionError("Checkpoint state must be a plain object", {
            details: { sessionId, checkpointId, category: "invalid-checkpoint" },
          });
        }
        const createdAt: unknown = candidate.createdAt;
        if (typeof createdAt !== "string" || createdAt.length === 0) {
          throw new SessionError("Checkpoint createdAt must be a non-empty timestamp string", {
            details: { sessionId, checkpointId, category: "invalid-checkpoint" },
          });
        }
        const stateJson = serializeJson(
          state,
          (error) =>
            new SessionError("Checkpoint state must be structurally cloneable data", {
              details: { sessionId, checkpointId, category: "invalid-checkpoint" },
              cause: error,
            }),
        );
        const metadataJson =
          candidate.metadata !== undefined
            ? serializeJson(
                candidate.metadata,
                (error) =>
                  new SessionError("Checkpoint metadata must be JSON-serializable data", {
                    details: { sessionId, checkpointId, category: "invalid-checkpoint" },
                    cause: error,
                  }),
              )
            : null;
        await tx.run(
          "INSERT INTO nexus_session_checkpoints (session_id, id, sequence, created_at, state, metadata) " +
            "VALUES (?, ?, ?, ?, ?, ?)",
          [sessionId, checkpointId, sequence, createdAt, stateJson, metadataJson],
        );
        await tx.run("UPDATE nexus_sessions SET revision = revision + 1 WHERE id = ?", [sessionId]);
        const stored: SessionCheckpoint = {
          id: checkpointId,
          sessionId,
          sequence,
          createdAt,
          state: parseStoredObject(stateJson, "checkpoint state"),
        };
        if (metadataJson !== null) {
          stored.metadata = parseStoredMetadata(metadataJson, "checkpoint metadata");
        }
        return stored;
      });
    });
  }

  async listCheckpoints(sessionId: string): Promise<SessionCheckpoint[]> {
    return this.guard("listCheckpoints", async () => {
      const session = await this.requireLive(this.db, sessionId);
      const rows = await this.db.query<CheckpointRow>(
        `SELECT ${CHECKPOINT_COLUMNS} FROM nexus_session_checkpoints WHERE session_id = ? ` +
          "ORDER BY sequence ASC, rowid ASC",
        [session.id],
      );
      return rows.map(toCheckpoint);
    });
  }

  async resume(sessionId: string, options: ResumeOptions = {}): Promise<ResumeResult> {
    return this.guard("resume", async () => {
      const db = this.db;
      const work = (tx: Database): Promise<ResumeResult> => this.resumeSnapshot(tx, sessionId, options);
      // Prefer a deferred read transaction so session, checkpoint, messages and next sequence
      // come from one snapshot; fall back to the write transaction for Database implementations
      // that do not expose the optional `readTransaction` (ADR-023).
      return db.readTransaction !== undefined ? db.readTransaction(work) : db.transaction(work);
    });
  }

  private async resumeSnapshot(tx: Database, sessionId: string, options: ResumeOptions): Promise<ResumeResult> {
    const session = await this.requireLive(tx, sessionId);
    const sid = session.id;
    let checkpoint: SessionCheckpoint | undefined;
    if (options.checkpointId !== undefined) {
      const checkpointId: unknown = options.checkpointId;
      const rows =
        typeof checkpointId === "string"
          ? await tx.query<CheckpointRow>(
              `SELECT ${CHECKPOINT_COLUMNS} FROM nexus_session_checkpoints WHERE session_id = ? AND id = ?`,
              [sid, checkpointId],
            )
          : [];
      const row = rows[0];
      if (row === undefined) {
        throw new SessionError(`Checkpoint "${String(checkpointId)}" was not found in session "${sid}"`, {
          details: { sessionId: sid, checkpointId, category: "not-found" },
        });
      }
      checkpoint = toCheckpoint(row);
    } else {
      const rows = await tx.query<CheckpointRow>(
        `SELECT ${CHECKPOINT_COLUMNS} FROM nexus_session_checkpoints WHERE session_id = ? ` +
          "ORDER BY sequence DESC, rowid DESC LIMIT 1",
        [sid],
      );
      const row = rows[0];
      if (row !== undefined) checkpoint = toCheckpoint(row);
    }
    let fromSequence = checkpoint?.sequence ?? 0;
    if (options.fromSequence !== undefined) {
      if (!Number.isInteger(options.fromSequence) || options.fromSequence < 0) {
        throw new SessionError("Resume fromSequence must be a non-negative integer", {
          details: { sessionId: sid, category: "invalid-options" },
        });
      }
      fromSequence = options.fromSequence;
    }
    const messageRows = await tx.query<MessageRow>(
      `SELECT ${MESSAGE_COLUMNS} FROM nexus_session_messages WHERE session_id = ? AND sequence > ? ORDER BY sequence ASC`,
      [sid, fromSequence],
    );
    const nextRows = await tx.query<{ next: number }>(
      "SELECT COALESCE(MAX(sequence), 0) + 1 AS next FROM nexus_session_messages WHERE session_id = ?",
      [sid],
    );
    const result: ResumeResult = {
      session: toDescriptor(session),
      messages: messageRows.map(toMessage),
      nextSequence: Number(nextRows[0]?.next ?? 1),
    };
    if (checkpoint !== undefined) result.checkpoint = checkpoint;
    return result;
  }

  private async transition(
    sessionId: string,
    to: SessionStatus,
    operation: string,
    options: { expectedRevision?: number } = {},
  ): Promise<SessionDescriptor> {
    return this.guard(operation, async () => {
      return this.db.transaction(async (tx) => {
        const updated = await this.transitionRow(tx, sessionId, to, options);
        return toDescriptor(updated);
      });
    });
  }

  private async transitionRow(
    tx: Database,
    sessionId: string,
    to: SessionStatus,
    options: { expectedRevision?: number },
  ): Promise<SessionRow> {
    const row = await this.requireLive(tx, sessionId);
    const from = requireStoredStatus(row.status, row.id);
    const actualRevision = Number(row.revision);
    assertExpectedRevision(row.id, actualRevision, options.expectedRevision);
    assertTransition(from, to);
    const timestamp = this.now();
    await tx.run("UPDATE nexus_sessions SET status = ?, updated_at = ?, revision = revision + 1 WHERE id = ?", [
      to,
      timestamp,
      row.id,
    ]);
    return { ...row, status: to, updated_at: timestamp, revision: actualRevision + 1 };
  }

  private async requireLive(db: Database, sessionId: unknown): Promise<SessionRow> {
    if (typeof sessionId !== "string") {
      throw new SessionError(`Session "${String(sessionId)}" was not found`, {
        details: { sessionId, category: "not-found" },
      });
    }
    const rows = await db.query<SessionRow>(`SELECT ${SESSION_COLUMNS} FROM nexus_sessions WHERE id = ?`, [
      sessionId,
    ]);
    const row = rows[0];
    if (row === undefined) {
      throw new SessionError(`Session "${sessionId}" was not found`, {
        details: { sessionId, category: "not-found" },
      });
    }
    if (row.status === "deleted") {
      throw new SessionError(`Session "${sessionId}" is deleted`, {
        details: { sessionId, category: "deleted" },
      });
    }
    return row;
  }

  private async ensureBusyTimeout(): Promise<void> {
    if (this.busyTimeoutMs === undefined || this.busyTimeoutApplied) return;
    await this.db.exec(`PRAGMA busy_timeout = ${this.busyTimeoutMs}`);
    this.busyTimeoutApplied = true;
  }

  private async guard<T>(operation: string, work: () => Promise<T>): Promise<T> {
    try {
      await this.ensureBusyTimeout();
      let retriesUsed = 0;
      for (;;) {
        try {
          return await work();
        } catch (error) {
          if (error instanceof SessionError || error instanceof ConflictError) throw error;
          if (retriesUsed < this.retries && isSqliteBusyError(error)) {
            retriesUsed += 1;
            if (this.retryDelayMs > 0) await delay(this.retryDelayMs);
            continue;
          }
          throw error;
        }
      }
    } catch (error) {
      if (error instanceof SessionError || error instanceof ConflictError) throw error;
      throw new SessionError(`Session store operation "${operation}" failed`, {
        cause: error,
        details: { category: "persistence-failed", operation },
      });
    }
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Walks the error cause chain looking for a SQLite busy/locked condition (SQLITE_BUSY = 5,
 * SQLITE_LOCKED = 6, or the driver's "database is locked" message). Driver errors from
 * `node:sqlite` expose `errcode`/`errstr`; wrapped `DatabaseError` instances keep the driver
 * error as `cause`.
 */
function isSqliteBusyError(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (typeof current === "object" && current !== null && !seen.has(current)) {
    seen.add(current);
    const record = current as Record<string, unknown>;
    const errcode = record.errcode;
    if (errcode === 5 || errcode === 6) return true;
    for (const field of ["code", "errstr", "message"]) {
      const value = record[field];
      if (typeof value === "string" && /SQLITE_(?:BUSY|LOCKED)|database (?:table )?is locked/i.test(value)) {
        return true;
      }
    }
    current = record.cause;
  }
  return false;
}
