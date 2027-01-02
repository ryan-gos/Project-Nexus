import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import {
  ConflictError,
  NotFoundError,
  NexusError,
  type Logger,
} from "@nexus/contracts";

export interface OpencodeSession {
  id: string;
  title?: string;
  projectID: string;
  cost: number;
  tokens: unknown;
  time: { created: number; updated: number; busy?: number; idle?: number; archived?: number };
  location: { directory: string };
  permissions?: Array<{ action?: string; resource?: string; effect?: string }>;
  outcome?: "succeeded" | "failed" | "interrupted";
  [key: string]: unknown;
}

export interface OpencodeMessage {
  id: string;
  type: string;
  time: { created: number; completed?: number };
  text?: string;
  content?: ReadonlyArray<Record<string, unknown>>;
  finish?: string;
  outcome?: string;
  [key: string]: unknown;
}

export interface OpencodeMessagePage {
  data: readonly OpencodeMessage[];
  cursor?: { previous?: string | null; next?: string | null };
}

export interface OpencodeListSessionsResponse {
  data: readonly OpencodeSession[];
  cursor?: unknown;
}

export interface OpencodeClientOptions {
  readonly baseUrl: string;
  readonly username: string;
  readonly password: string;
  readonly requestTimeoutMs: number;
  readonly logger: Logger;
}

export class OpencodeError extends NexusError {
  readonly status: number | undefined;

  constructor(message: string, options: { status?: number; cause?: unknown } = {}) {
    super(message, { cause: options.cause });
    this.name = "OpencodeError";
    this.status = options.status;
  }
}

export class OpencodeClient {
  private readonly baseUrl: string;
  private readonly username: string;
  private readonly password: string;
  private readonly requestTimeoutMs: number;
  private readonly logger: Logger;
  private readonly basicToken: string;

  constructor(options: OpencodeClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.username = options.username;
    this.password = options.password;
    this.requestTimeoutMs = options.requestTimeoutMs;
    this.logger = options.logger;
    this.basicToken = "Basic " + Buffer.from(this.username + ":" + this.password).toString("base64");
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = {
      Accept: "application/json",
      Authorization: this.basicToken,
    };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const signal = AbortSignal.timeout(this.requestTimeoutMs);
    let response: Response;
    try {
      response = await fetch(this.baseUrl + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal,
      });
    } catch (error) {
      if (error instanceof DOMException && error.name === "TimeoutError") {
        throw new OpencodeError("OpenCode request timed out", { cause: error });
      }
      throw new OpencodeError("OpenCode request failed", { cause: error });
    }

    if (response.status === 204) return undefined as T;
    const text = await response.text();
    if (response.ok) {
      if (text.length === 0) return undefined as T;
      try {
        return JSON.parse(text) as T;
      } catch (error) {
        throw new OpencodeError("OpenCode returned invalid JSON", { status: response.status, cause: error });
      }
    }

    // Never include upstream response bodies in bridge-visible errors.
    if (response.status === 404) {
      throw new NotFoundError("OpenCode resource was not found", {
        details: { status: response.status },
        cause: new OpencodeError("OpenCode request failed with status " + response.status, { status: response.status }),
      });
    }
    if (response.status === 409) {
      throw new ConflictError("OpenCode request conflicted", {
        details: { status: response.status },
        cause: new OpencodeError("OpenCode request failed with status " + response.status, { status: response.status }),
      });
    }
    if (response.status === 401 || response.status === 403) {
      throw new OpencodeError("OpenCode authentication or authorization failed", {
        status: response.status,
        cause: new OpencodeError("OpenCode request failed with status " + response.status, { status: response.status }),
      });
    }
    throw new OpencodeError("OpenCode request failed with status " + response.status, {
      status: response.status,
    });
  }

  async info(): Promise<unknown> {
    return this.request<unknown>("GET", "/api/info");
  }

  async listSessions(directory: string, limit: number): Promise<readonly OpencodeSession[]> {
    const url = new URL("/api/session", this.baseUrl + "/");
    url.searchParams.set("directory", directory);
    url.searchParams.set("archived", "false");
    url.searchParams.set("limit", String(limit));
    const response = await this.request<OpencodeListSessionsResponse>("GET", url.pathname + url.search);
    return response.data;
  }

  async getSession(sessionId: string): Promise<OpencodeSession> {
    const response = await this.request<{ data: OpencodeSession }>("GET", "/api/session/" + encodeURIComponent(sessionId));
    return response.data;
  }

  async createSession(input: { title?: string; directory: string; permissions?: ReadonlyArray<{ action: string; resource: string; effect: "allow" | "deny" | "ask" }> }): Promise<OpencodeSession> {
    const body: Record<string, unknown> = { location: { directory: input.directory } };
    if (input.title !== undefined) body.title = input.title;
    if (input.permissions !== undefined) body.permissions = input.permissions;
    const response = await this.request<{ data: OpencodeSession }>("POST", "/api/session", body);
    return response.data;
  }

  async prompt(sessionId: string, text: string, idempotencyId?: string): Promise<{ id: string }> {
    const body: Record<string, unknown> = { text };
    if (idempotencyId !== undefined) body.id = idempotencyId;
    const response = await this.request<{ data: { id: string } }>(
      "POST",
      "/api/session/" + encodeURIComponent(sessionId) + "/prompt",
      body,
    );
    return response.data;
  }

  async listMessagesPage(
    sessionId: string,
    input: { limit: number; order?: "asc" | "desc"; cursor?: string },
  ): Promise<OpencodeMessagePage> {
    const url = new URL("/api/session/" + encodeURIComponent(sessionId) + "/message", this.baseUrl + "/");
    url.searchParams.set("limit", String(input.limit));
    if (input.cursor !== undefined && input.cursor !== "") {
      // Cursors are opaque and must not be combined with order.
    } else if (input.order !== undefined) {
      url.searchParams.set("order", input.order);
    }
    return this.request<OpencodeMessagePage>("GET", url.pathname + url.search);
  }

  async listMessages(sessionId: string, limit: number): Promise<OpencodeMessagePage> {
    return this.listMessagesPage(sessionId, { limit, order: "asc" });
  }

  async interrupt(sessionId: string): Promise<void> {
    await this.request<void>("POST", "/api/session/" + encodeURIComponent(sessionId) + "/interrupt");
  }

  async wait(sessionId: string, timeoutMs: number): Promise<boolean> {
    try {
      const response = await fetch(
        this.baseUrl + "/api/experimental/session/" + encodeURIComponent(sessionId) + "/wait",
        {
          method: "POST",
          headers: { Accept: "application/json", Authorization: this.basicToken },
          signal: AbortSignal.timeout(timeoutMs),
        },
      );
      if (response.status === 204) return true;
      if (response.ok) return true;
      return false;
    } catch (error) {
      if (error instanceof DOMException && error.name === "TimeoutError") return false;
      throw new OpencodeError("OpenCode wait request failed", { cause: error });
    }
  }
}

export function extractAssistantText(messages: readonly OpencodeMessage[]): string {
  const parts: string[] = [];
  for (const message of messages) {
    if (message.type !== "assistant") continue;
    if (typeof message.text === "string") {
      parts.push(message.text);
      continue;
    }
    const content = message.content;
    if (content === undefined) continue;
    for (const part of content) {
      if (part["type"] === "text" && typeof part["text"] === "string") parts.push(part["text"]);
    }
  }
  return parts.join("\n").trim();
}

export function canonicalizePath(value: string): string | undefined {
  const resolved = resolve(value);
  try {
    return realpathSync(resolved);
  } catch {
    return undefined;
  }
}

export function isAllowedDirectory(session: OpencodeSession, projectRoot: string): boolean {
  const sessionPath = canonicalizePath(session.location.directory);
  const root = canonicalizePath(projectRoot);
  if (sessionPath === undefined || root === undefined) return false;
  if (process.platform === "win32") return sessionPath.toLowerCase() === root.toLowerCase();
  return sessionPath === root;
}

export function filterAllowedSessions(
  sessions: readonly OpencodeSession[],
  projectRoot: string,
): { sessions: OpencodeSession[]; skippedOutsideRoot: number } {
  const allowed = sessions.filter((session) => isAllowedDirectory(session, projectRoot));
  return { sessions: allowed, skippedOutsideRoot: sessions.length - allowed.length };
}

export function isDenyAllOnlyPermissions(permissions: unknown): boolean {
  if (!Array.isArray(permissions)) return false;
  if (permissions.length !== 1) return false;
  const rule = permissions[0];
  if (rule === null || typeof rule !== "object" || Array.isArray(rule)) return false;
  const record = rule as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const expected = ["action", "effect", "resource"];
  if (keys.length !== expected.length || keys.some((key, index) => key !== expected[index])) return false;
  if (record["action"] !== "*") return false;
  if (record["resource"] !== "*") return false;
  if (record["effect"] !== "deny") return false;
  return true;
}

export function safeSession(session: OpencodeSession, projectRoot?: string): Record<string, unknown> {
  const result: Record<string, unknown> = {
    id: session.id,
    title: session.title,
    outcome: session.outcome,
    projectID: session.projectID,
    time: session.time,
  };
  if (projectRoot !== undefined) result["projectRootAllowed"] = isAllowedDirectory(session, projectRoot);
  return result;
}
