import { createHash, randomUUID } from "node:crypto";
import {
  ConflictError,
  NotFoundError,
  type Logger,
} from "@nexus/contracts";
import { isDenyAllOnlyPermissions } from "./opencode.js";
import type { OpencodeClient, OpencodeMessage, OpencodeSession } from "./opencode.js";

export type TaskStatus = "queued" | "running" | "completed" | "failed" | "cancelled" | "unknown";

export interface TaskRecord {
  taskId: string;
  sessionId: string;
  text: string;
  idempotencyKey?: string;
  status: TaskStatus;
  createdAt: number;
  updatedAt: number;
  correlation: "unverified" | "correlated";
  outcome?: "succeeded" | "failed" | "interrupted";
  finalText?: string;
  error?: string;
  failureStreak?: number;
  nextRefreshAt?: number;
}

export interface TaskTrackerOptions {
  readonly client: OpencodeClient;
  readonly projectRoot: string;
  readonly logger: Logger;
  readonly maxTasks?: number;
  readonly maxActiveTasks?: number;
  readonly maxActiveTasksPerSession?: number;
  readonly maxTaskAgeMs?: number;
  readonly maxRefreshConcurrency?: number;
  readonly idempotencyTtlMs?: number;
  readonly pollFailureBaseMs?: number;
  readonly pollFailureMaxMs?: number;
  readonly cancelTimeoutMs?: number;
  readonly messagePageSize?: number;
}

const DEFAULT_MAX_TASKS = 500;
const DEFAULT_MAX_ACTIVE_TASKS = 8;
const DEFAULT_MAX_ACTIVE_TASKS_PER_SESSION = 1;
const DEFAULT_MAX_TASK_AGE_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_REFRESH_CONCURRENCY = 4;
const DEFAULT_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_POLL_FAILURE_BASE_MS = 2_000;
const DEFAULT_POLL_FAILURE_MAX_MS = 30_000;
const DEFAULT_CANCEL_TIMEOUT_MS = 10_000;
const DEFAULT_MESSAGE_PAGE_SIZE = 200;
const MAX_MESSAGE_PAGES = 500;

function hashId(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 48);
}

function assistantText(message: OpencodeMessage): string {
  if (typeof message.text === "string") return message.text;
  return (message.content ?? [])
    .filter((part) => part["type"] === "text" && typeof part["text"] === "string")
    .map((part) => part["text"] as string)
    .join("\n")
    .trim();
}

function idleOutcome(message: OpencodeMessage): "succeeded" | "failed" | "interrupted" | undefined {
  if (message.type !== "idle") return undefined;
  if (message.outcome === "succeeded" || message.outcome === "failed" || message.outcome === "interrupted") {
    return message.outcome;
  }
  return undefined;
}

function statusFromOutcome(outcome: "succeeded" | "failed" | "interrupted" | undefined): TaskStatus {
  if (outcome === "succeeded") return "completed";
  if (outcome === "failed") return "failed";
  if (outcome === "interrupted") return "cancelled";
  return "unknown";
}

function isTerminalTask(status: TaskStatus): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

function isValidTimestamp(message: OpencodeMessage): boolean {
  return typeof message.time?.created === "number" && Number.isFinite(message.time.created);
}

async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (true) {
      const index = cursor++;
      if (index >= items.length) return;
      results[index] = await fn(items[index]!);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * Correlates a submitted user-message ID to its assistant result.
 *
 * OpenCode v2 message ordering is newest-first. For a given user prompt ID, the
 * assistant message created at/after the prompt and the following idle message
 * form that prompt's turn. We never use session.outcome or the latest assistant
 * message alone: if the correlation chain is absent, the task returns unknown.
 */
export function correlateTaskResult(messages: readonly OpencodeMessage[], userMessageId: string): {
  status: TaskStatus;
  outcome?: "succeeded" | "failed" | "interrupted";
  finalText?: string;
} {
  const deduped: OpencodeMessage[] = [];
  const seen = new Map<string, OpencodeMessage>();
  for (const message of messages) {
    const existing = seen.get(message.id);
    if (existing !== undefined) {
      if (existing.type !== message.type || existing.time?.created !== message.time?.created || existing.text !== message.text) {
        return { status: "unknown" };
      }
      continue;
    }
    seen.set(message.id, message);
    deduped.push(message);
  }

  const ordered = [...deduped].sort((a, b) => (a.time?.created ?? 0) - (b.time?.created ?? 0));
  const index = ordered.findIndex((message) => message.type === "user" && message.id === userMessageId);
  if (index < 0) return { status: "unknown" };

  const userCreated = ordered[index]?.time?.created;
  if (typeof userCreated !== "number" || !Number.isFinite(userCreated)) return { status: "unknown" };

  const nextUser = ordered.slice(index + 1).find((message) => message.type === "user");
  const nextUserCreated = nextUser?.time?.created;
  if (nextUser !== undefined && (typeof nextUserCreated !== "number" || !Number.isFinite(nextUserCreated))) {
    return { status: "unknown" };
  }
  const boundary = nextUserCreated === undefined ? Number.POSITIVE_INFINITY : nextUserCreated;
  const turnMessages = ordered
    .slice(index + 1)
    .filter((message) => (message.time?.created ?? 0) < boundary);
  const turnAssistants = turnMessages.filter(
    (message) => message.type === "assistant" && (message.time?.created ?? 0) >= userCreated,
  );
  if (turnAssistants.length === 0) return { status: "unknown" };
  if (turnMessages.some((message) => typeof message.time?.created !== "number" || !Number.isFinite(message.time.created))) {
    return { status: "unknown" };
  }

  const idleTerminals = turnMessages.filter(
    (message) => message.type === "idle" && idleOutcome(message) !== undefined,
  );
  if (idleTerminals.length > 1) return { status: "unknown" };
  const assistantError = turnMessages
    .slice()
    .reverse()
    .find((message) => message.type === "assistant" && message.finish === "error");
  const terminal = idleTerminals[0] ?? assistantError;
  if (terminal === undefined) return { status: "unknown" };

  const idle = idleOutcome(terminal);
  if (idle !== undefined) {
    const finalAssistant = turnAssistants.slice().reverse()[0];
    const finalText = finalAssistant === undefined ? "" : assistantText(finalAssistant);
    return {
      status: statusFromOutcome(idle),
      outcome: idle,
      finalText: finalText.length > 0 ? finalText : undefined,
    };
  }

  const finalAssistant = turnAssistants.slice().reverse()[0];
  const finalText = finalAssistant === undefined ? "" : assistantText(finalAssistant);
  return {
    status: "failed",
    outcome: "failed",
    finalText: finalText.length > 0 ? finalText : undefined,
  };
}

export class TaskTracker {
  private readonly client: OpencodeClient;
  private readonly projectRoot: string;
  private readonly logger: Logger;
  private readonly maxTasks: number;
  private readonly maxActiveTasks: number;
  private readonly maxActiveTasksPerSession: number;
  private readonly maxTaskAgeMs: number;
  private readonly maxRefreshConcurrency: number;
  private readonly idempotencyTtlMs: number;
  private readonly pollFailureBaseMs: number;
  private readonly pollFailureMaxMs: number;
  private readonly cancelTimeoutMs: number;
  private readonly messagePageSize: number;
  private readonly tasks = new Map<string, TaskRecord>();
  private readonly idempotency = new Map<string, Map<string, string>>();
  private readonly sessionActive = new Map<string, Set<string>>();
  private readonly activeTaskIds = new Set<string>();
  private readonly refreshChains = new Map<string, Promise<TaskRecord>>();

  constructor(options: TaskTrackerOptions) {
    this.client = options.client;
    this.projectRoot = options.projectRoot;
    this.logger = options.logger;
    this.maxTasks = options.maxTasks ?? DEFAULT_MAX_TASKS;
    this.maxActiveTasks = options.maxActiveTasks ?? DEFAULT_MAX_ACTIVE_TASKS;
    this.maxActiveTasksPerSession = options.maxActiveTasksPerSession ?? DEFAULT_MAX_ACTIVE_TASKS_PER_SESSION;
    this.maxTaskAgeMs = options.maxTaskAgeMs ?? DEFAULT_MAX_TASK_AGE_MS;
    this.maxRefreshConcurrency = options.maxRefreshConcurrency ?? DEFAULT_MAX_REFRESH_CONCURRENCY;
    this.idempotencyTtlMs = options.idempotencyTtlMs ?? DEFAULT_IDEMPOTENCY_TTL_MS;
    this.pollFailureBaseMs = options.pollFailureBaseMs ?? DEFAULT_POLL_FAILURE_BASE_MS;
    this.pollFailureMaxMs = options.pollFailureMaxMs ?? DEFAULT_POLL_FAILURE_MAX_MS;
    this.cancelTimeoutMs = options.cancelTimeoutMs ?? DEFAULT_CANCEL_TIMEOUT_MS;
    this.messagePageSize = options.messagePageSize ?? DEFAULT_MESSAGE_PAGE_SIZE;
  }

  private ensureSession(session: OpencodeSession): void {
    if (session.location.directory !== this.projectRoot) {
      throw new ConflictError("OpenCode session is outside the configured project root");
    }
  }

  private addActive(sessionId: string, taskId: string): void {
    this.activeTaskIds.add(taskId);
    let ids = this.sessionActive.get(sessionId);
    if (ids === undefined) {
      ids = new Set<string>();
      this.sessionActive.set(sessionId, ids);
    }
    ids.add(taskId);
  }

  private removeActive(sessionId: string, taskId: string): void {
    this.activeTaskIds.delete(taskId);
    const ids = this.sessionActive.get(sessionId);
    if (ids === undefined) return;
    ids.delete(taskId);
    if (ids.size === 0) this.sessionActive.delete(sessionId);
  }

  private countActiveTasks(): number {
    return this.activeTaskIds.size;
  }

  private countActiveInSession(sessionId: string): number {
    return this.sessionActive.get(sessionId)?.size ?? 0;
  }

  private removeIdempotencyForTask(task: TaskRecord): void {
    if (task.idempotencyKey === undefined) return;
    const scope = this.idempotency.get(task.sessionId);
    if (scope?.get(task.idempotencyKey) === task.taskId) {
      scope.delete(task.idempotencyKey);
      if (scope.size === 0) this.idempotency.delete(task.sessionId);
    }
  }

  private record(task: TaskRecord): TaskRecord {
    this.tasks.set(task.taskId, task);
    this.prune();
    return task;
  }

  private prune(now = Date.now()): void {
    if (this.tasks.size <= this.maxTasks) return;
    const expiredTerminal = [...this.tasks.values()]
      .filter((task) => isTerminalTask(task.status) && task.createdAt + this.maxTaskAgeMs < now);
    const oldestTerminal = [...this.tasks.values()]
      .filter((task) => isTerminalTask(task.status))
      .sort((a, b) => a.createdAt - b.createdAt);
    const candidates = [...new Map([...expiredTerminal, ...oldestTerminal].map((task) => [task.taskId, task])).values()];
    for (const task of candidates) {
      if (this.tasks.size <= this.maxTasks) break;
      this.tasks.delete(task.taskId);
      this.removeIdempotencyForTask(task);
      this.removeActive(task.sessionId, task.taskId);
    }
  }

  async submit(input: { sessionId: string; text: string; idempotencyKey?: string }): Promise<TaskRecord> {
    const trimmed = input.text.trim();
    if (trimmed.length === 0) throw new ConflictError("Task text must not be empty");

    if (input.idempotencyKey !== undefined) {
      const scope = this.idempotency.get(input.sessionId);
      const existingId = scope?.get(input.idempotencyKey);
      if (existingId !== undefined) {
        const existing = this.tasks.get(existingId);
        const expired =
          existing !== undefined &&
          isTerminalTask(existing.status) &&
          existing.createdAt + this.idempotencyTtlMs < Date.now();
        if (expired) {
          this.tasks.delete(existingId);
          this.removeIdempotencyForTask({ ...existing, idempotencyKey: input.idempotencyKey });
        } else if (existing !== undefined && existing.sessionId === input.sessionId && existing.text === trimmed) {
          return existing;
        } else {
          throw new ConflictError("Idempotency key was reused with different task content");
        }
      }
    }

    if (this.countActiveTasks() >= this.maxActiveTasks) {
      throw new ConflictError(`Task capacity exceeded: global limit ${this.maxActiveTasks}`);
    }
    if (this.countActiveInSession(input.sessionId) >= this.maxActiveTasksPerSession) {
      throw new ConflictError(`Task capacity exceeded: session ${input.sessionId} limit ${this.maxActiveTasksPerSession}`);
    }

    const reservation = `reserve:${randomUUID()}`;
    this.addActive(input.sessionId, reservation);
    try {
      const session = await this.client.getSession(input.sessionId);
      this.ensureSession(session);
      if (!isDenyAllOnlyPermissions(session.permissions)) {
        throw new ConflictError("Session permissions are not restricted; remote task dispatch is disabled");
      }
      const idempotencyId = input.idempotencyKey === undefined ? undefined : "msg_" + hashId(input.idempotencyKey);
      const message = await this.client.prompt(input.sessionId, trimmed, idempotencyId);
      const now = Date.now();
      const task: TaskRecord = {
        taskId: message.id,
        sessionId: input.sessionId,
        text: trimmed,
        idempotencyKey: input.idempotencyKey,
        status: "queued",
        createdAt: now,
        updatedAt: now,
        correlation: "unverified",
      };
      this.removeActive(input.sessionId, reservation);
      this.addActive(input.sessionId, task.taskId);
      if (input.idempotencyKey !== undefined) {
        let scope = this.idempotency.get(input.sessionId);
        if (scope === undefined) {
          scope = new Map<string, string>();
          this.idempotency.set(input.sessionId, scope);
        }
        scope.set(input.idempotencyKey, task.taskId);
      }
      this.record(task);
      this.logger.info("bridge.task.submitted", { taskId: task.taskId, sessionId: task.sessionId });
      return task;
    } catch (error) {
      this.removeActive(input.sessionId, reservation);
      throw error;
    }
  }

  async get(taskId: string): Promise<TaskRecord> {
    const task = this.tasks.get(taskId);
    if (task === undefined) throw new NotFoundError("Task was not found after Bridge restart; task tracking is in-memory");
    return this.refresh(task);
  }

  private enqueueRefresh(taskId: string, work: () => Promise<TaskRecord>): Promise<TaskRecord> {
    const previous = this.refreshChains.get(taskId) ?? Promise.resolve();
    const chained = previous
      .then(work, work)
      .catch((error: unknown) => {
        const current = this.tasks.get(taskId);
        if (current === undefined) throw error;
        if (isTerminalTask(current.status)) return current;
        const updated: TaskRecord = {
          ...current,
          status: "unknown",
          updatedAt: Date.now(),
          error: error instanceof Error ? error.message : "Refresh failed",
        };
        this.tasks.set(taskId, updated);
        return updated;
      });
    this.refreshChains.set(taskId, chained);
    void chained.then(() => {
      if (this.refreshChains.get(taskId) === chained) this.refreshChains.delete(taskId);
    });
    return chained;
  }

  private backoff(failureStreak: number): number {
    const exponent = Math.min(failureStreak, 10);
    return Math.min(this.pollFailureMaxMs, this.pollFailureBaseMs * 2 ** exponent);
  }

  private markFailure(current: TaskRecord, message: string): TaskRecord {
    const failureStreak = (current.failureStreak ?? 0) + 1;
    const updated: TaskRecord = {
      ...current,
      status: "unknown",
      updatedAt: Date.now(),
      error: message,
      failureStreak,
      nextRefreshAt: Date.now() + this.backoff(failureStreak),
    };
    this.tasks.set(current.taskId, updated);
    return updated;
  }

  private markUnknown(taskId: string, message: string): TaskRecord {
    const current = this.tasks.get(taskId);
    if (current === undefined) throw new NotFoundError("Task was not found after Bridge restart; task tracking is in-memory");
    if (isTerminalTask(current.status)) return current;
    const failureStreak = (current.failureStreak ?? 0) + 1;
    const updated: TaskRecord = {
      ...current,
      status: "unknown",
      updatedAt: Date.now(),
      error: message,
      failureStreak,
      nextRefreshAt: Date.now() + this.backoff(failureStreak),
    };
    this.tasks.set(taskId, updated);
    return updated;
  }

  private setTerminal(taskId: string, patch: Partial<Pick<TaskRecord, "status" | "outcome" | "finalText" | "correlation">> & { failureStreak?: number; nextRefreshAt?: number }): TaskRecord {
    const current = this.tasks.get(taskId);
    if (current === undefined) throw new NotFoundError("Task was not found after Bridge restart; task tracking is in-memory");
    if (isTerminalTask(current.status)) return current;
    const updated: TaskRecord = {
      ...current,
      ...patch,
      updatedAt: Date.now(),
      failureStreak: patch.failureStreak ?? 0,
      nextRefreshAt: patch.nextRefreshAt,
    };
    this.tasks.set(taskId, updated);
    this.removeActive(current.sessionId, taskId);
    return updated;
  }

  private async fetchMessages(sessionId: string): Promise<{ data: OpencodeMessage[]; complete: boolean }> {
    const all: OpencodeMessage[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    let order: "asc" | undefined = "asc";
    let previousCursor: string | undefined;
    for (let pageIndex = 0; pageIndex < MAX_MESSAGE_PAGES; pageIndex += 1) {
      if (cursor !== undefined && cursor === previousCursor) return { data: all, complete: false };
      previousCursor = cursor;
      const page = await this.client.listMessagesPage(sessionId, { limit: this.messagePageSize, order, cursor });
      for (const message of page.data) {
        if (seen.has(message.id)) continue;
        seen.add(message.id);
        all.push(message);
      }
      const next = page.cursor?.next;
      if (next === undefined || next === null) return { data: all, complete: true };
      cursor = next;
      order = undefined;
    }
    return { data: all, complete: false };
  }

  private async performRefresh(taskId: string): Promise<TaskRecord> {
    const current = this.tasks.get(taskId);
    if (current === undefined) throw new NotFoundError("Task was not found after Bridge restart; task tracking is in-memory");
    if (isTerminalTask(current.status)) return current;

    let session: OpencodeSession;
    try {
      session = await this.client.getSession(current.sessionId);
    } catch {
      return this.markFailure(current, "OpenCode session unavailable");
    }
    try {
      this.ensureSession(session);
    } catch (error) {
      return this.markFailure(current, error instanceof Error ? error.message : "Session is outside the configured project root");
    }

    let page: { data: OpencodeMessage[]; complete: boolean };
    try {
      page = await this.fetchMessages(current.sessionId);
    } catch {
      return this.markFailure(current, "OpenCode message listing failed");
    }
    if (!page.complete) {
      const failureStreak = (current.failureStreak ?? 0) + 1;
      const updated: TaskRecord = {
        ...current,
        status: "unknown",
        updatedAt: Date.now(),
        error: "Message pagination incomplete; refusing to infer completion",
        failureStreak,
        nextRefreshAt: Date.now() + this.backoff(failureStreak),
      };
      this.tasks.set(taskId, updated);
      return updated;
    }

    const correlated = correlateTaskResult(page.data, taskId);
    if (isTerminalTask(correlated.status)) {
      const updated = this.setTerminal(taskId, {
        status: correlated.status,
        outcome: correlated.outcome,
        finalText: correlated.finalText,
        correlation: "correlated",
        failureStreak: 0,
        nextRefreshAt: undefined,
      });
      this.logger.info("bridge.task.terminal", { taskId, status: updated.status });
      return updated;
    }

    const done = await this.client.wait(current.sessionId, 1_500).catch(() => false);
    if (done) {
      try {
        const latest = await this.fetchMessages(current.sessionId);
        if (latest.complete) {
          const again = correlateTaskResult(latest.data, taskId);
          if (isTerminalTask(again.status)) {
            const updated = this.setTerminal(taskId, {
              status: again.status,
              outcome: again.outcome,
              finalText: again.finalText,
              correlation: "correlated",
              failureStreak: 0,
              nextRefreshAt: undefined,
            });
            this.logger.info("bridge.task.terminal", { taskId, status: updated.status });
            return updated;
          }
        }
      } catch {
        // Keep the task running when the follow-up listing fails.
      }
    }

    const updated: TaskRecord = { ...current, status: "running", updatedAt: Date.now(), failureStreak: 0, nextRefreshAt: undefined };
    this.tasks.set(taskId, updated);
    return updated;
  }

  private refreshById(taskId: string): Promise<TaskRecord> {
    const current = this.tasks.get(taskId);
    if (current === undefined) return Promise.reject(new NotFoundError("Task was not found after Bridge restart; task tracking is in-memory"));
    return this.enqueueRefresh(taskId, () => this.performRefresh(taskId));
  }

  async refresh(task: TaskRecord): Promise<TaskRecord> {
    if (isTerminalTask(task.status)) return task;
    return this.enqueueRefresh(task.taskId, () => this.performRefresh(task.taskId));
  }

  async refreshAll(): Promise<void> {
    const now = Date.now();
    const pending = [...this.tasks.values()].filter(
      (task) => !isTerminalTask(task.status) && (task.nextRefreshAt === undefined || task.nextRefreshAt <= now),
    );
    await mapLimit(pending, this.maxRefreshConcurrency, (task) => this.refresh(task));
  }

  async cancel(taskId: string): Promise<TaskRecord> {
    const current = this.tasks.get(taskId);
    if (current === undefined) throw new NotFoundError("Task was not found after Bridge restart; task tracking is in-memory");
    const refreshed = await this.refresh(current);
    if (isTerminalTask(refreshed.status)) return refreshed;

    const otherActive = [...(this.sessionActive.get(refreshed.sessionId) ?? [])].filter(
      (id) => id !== taskId && this.activeTaskIds.has(id),
    );
    if (otherActive.length > 0) {
      throw new ConflictError(`Cancellation refused: ${otherActive.length} other active task(s) exist in session ${refreshed.sessionId}`);
    }

    try {
      await this.client.interrupt(refreshed.sessionId);
    } catch (error) {
      return this.markUnknown(taskId, `Cancellation request failed: ${error instanceof Error ? error.message : String(error)}`);
    }

    const deadline = Date.now() + this.cancelTimeoutMs;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      const updated = await this.refreshById(taskId);
      if (isTerminalTask(updated.status)) {
        this.logger.info("bridge.task.cancelled", { taskId: updated.taskId, status: updated.status });
        return updated;
      }
    }
    return this.markUnknown(taskId, "Cancellation was requested but completion was not observed");
  }
}
