export const SessionRoles = ["system", "user", "assistant", "tool"] as const;

export type SessionRole = (typeof SessionRoles)[number];

export const SessionStatuses = ["active", "archived", "deleted"] as const;

export type SessionStatus = (typeof SessionStatuses)[number];

export interface SessionDescriptor {
  id: string;
  title?: string;
  agentId?: string;
  providerId?: string;
  createdAt: string;
  updatedAt: string;
  metadata: Record<string, unknown>;
  /** Optional lifecycle status (additive, Wave 02); absent is treated as `active`. */
  status?: SessionStatus;
}

export interface SessionMessage {
  id: string;
  sessionId: string;
  role: SessionRole;
  content: string;
  createdAt: string;
  metadata?: Record<string, unknown>;
  /** Monotonic per-session sequence starting at 1; primary ordering key (additive, Wave 02). */
  sequence?: number;
  /** Agent run that produced this message, when applicable. */
  runId?: string;
  correlationId?: string;
  causationId?: string;
  eventId?: string;
}

export interface CreateSessionInput {
  id?: string;
  title?: string;
  agentId?: string;
  providerId?: string;
  metadata?: Record<string, unknown>;
}

export interface AppendMessageInput {
  role: SessionRole;
  content: string;
  metadata?: Record<string, unknown>;
  /** Optional correlation fields copied onto the stored message (additive, Wave 02). */
  runId?: string;
  correlationId?: string;
  causationId?: string;
  eventId?: string;
}

/**
 * Persistence boundary for sessions. Wave 01 ships the contract only;
 * concrete stores are delivered by later waves (in-memory, SQLite, remote).
 */
export interface SessionStore {
  create(input?: CreateSessionInput): Promise<SessionDescriptor>;
  get(id: string): Promise<SessionDescriptor | undefined>;
  list(): Promise<SessionDescriptor[]>;
  appendMessage(sessionId: string, input: AppendMessageInput): Promise<SessionMessage>;
  messages(sessionId: string): Promise<SessionMessage[]>;
  delete(id: string): Promise<boolean>;
  listCheckpoints?(sessionId: string): Promise<SessionCheckpoint[]>;
  saveCheckpoint?(checkpoint: SessionCheckpoint): Promise<SessionCheckpoint>;
  resume?(sessionId: string, options?: ResumeOptions): Promise<ResumeResult>;
}

/** Opaque resumable snapshot of session state at a known message sequence. */
export interface SessionCheckpoint {
  id: string;
  sessionId: string;
  /** Last message sequence covered by the checkpoint; 0 means before the first message. */
  sequence: number;
  createdAt: string;
  state: Record<string, unknown>;
  metadata?: Record<string, unknown>;
}

export interface ResumeOptions {
  /** Resume from a specific checkpoint id (must belong to the session). */
  checkpointId?: string;
  /** Resume from an explicit sequence; overrides the checkpoint sequence when both are given. */
  fromSequence?: number;
}

export interface ResumeResult {
  session: SessionDescriptor;
  checkpoint?: SessionCheckpoint;
  /** Messages with `sequence` greater than the resume cursor, ascending. */
  messages: SessionMessage[];
  /** Sequence the next appended message will receive. */
  nextSequence: number;
}

/** Reserved event names for future session runtime domain events (not emitted yet). */
export const SessionEventTypes = {
  Created: "nexus.session.created",
  Archived: "nexus.session.archived",
  MessageAppended: "nexus.session.message.appended",
  CheckpointSaved: "nexus.session.checkpoint.saved",
  Resumed: "nexus.session.resumed",
} as const;

export type SessionEventType = (typeof SessionEventTypes)[keyof typeof SessionEventTypes];

/** Payload of `nexus.session.created` (additive, Wave 02-D). */
export interface SessionCreatedEventPayload {
  sessionId: string;
  createdAt: string;
  agentId?: string;
  providerId?: string;
}

/** Payload of `nexus.session.archived`. */
export interface SessionArchivedEventPayload {
  sessionId: string;
  status: SessionStatus;
  updatedAt?: string;
}

/** Payload of `nexus.session.message.appended`. */
export interface SessionMessageAppendedEventPayload {
  sessionId: string;
  messageId: string;
  role: SessionRole;
  content?: string;
  sequence?: number;
  createdAt?: string;
  runId?: string;
  correlationId?: string;
}

/** Payload of `nexus.session.checkpoint.saved`. */
export interface SessionCheckpointSavedEventPayload {
  sessionId: string;
  checkpointId: string;
  sequence: number;
  createdAt: string;
}

/** Payload of `nexus.session.resumed`. */
export interface SessionResumedEventPayload {
  sessionId: string;
  checkpointId?: string;
  fromSequence?: number;
  nextSequence: number;
  messageCount: number;
}

/** Union of every `nexus.session.*` payload (additive, Wave 02-D). */
export type SessionEventPayload =
  | SessionCreatedEventPayload
  | SessionArchivedEventPayload
  | SessionMessageAppendedEventPayload
  | SessionCheckpointSavedEventPayload
  | SessionResumedEventPayload;
