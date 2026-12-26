export const SessionRoles = ["system", "user", "assistant", "tool"] as const;

export type SessionRole = (typeof SessionRoles)[number];

export interface SessionDescriptor {
  id: string;
  title?: string;
  agentId?: string;
  providerId?: string;
  createdAt: string;
  updatedAt: string;
  metadata: Record<string, unknown>;
}

export interface SessionMessage {
  id: string;
  sessionId: string;
  role: SessionRole;
  content: string;
  createdAt: string;
  metadata?: Record<string, unknown>;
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
}
