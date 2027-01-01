import { createHash, randomBytes } from "node:crypto";
import {
  ConflictError,
  NotFoundError,
  type Logger,
} from "@nexus/contracts";
import { extractAssistantText, type OpencodeClient, type OpencodeSession } from "./opencode.js";

export type TaskStatus = "queued" | "running" | "completed" | "failed" | "cancelled" | "unknown";

export interface TaskRecord {
  taskId: string;
  sessionId: string;
  text: string;
  idempotencyKey?: string;
  status: TaskStatus;
  createdAt: number;
  updatedAt: number;
  outcome?: "succeeded" | "failed" | "interrupted";
  finalText?: string;
  error?: string;
}

export interface TaskTrackerOptions {
  readonly client: OpencodeClient;
  readonly projectRoot: string;
  readonly logger: Logger;
  readonly maxTasks?: number;
}

const DEFAULT_MAX_TASKS = 500;

function hashId(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 48);
}

function newMessageId(): string {
  return "msg_" + randomBytes(24).toString("base64url");
}

function outcomeOf(session: OpencodeSession): TaskRecord["outcome"] | undefined {
  if (session.outcome === "succeeded" || session.outcome === "failed" || session.outcome === "interrupted") {
    return session.outcome;
  }
  return undefined;
}

function statusFromOutcome(outcome: TaskRecord["outcome"] | undefined): TaskStatus {
  if (outcome === "succeeded") return "completed";
  if (outcome === "failed") return "failed";
  if (outcome === "interrupted") return "cancelled";
  return "unknown";
}

export class TaskTracker {
  private readonly client: OpencodeClient;
  private readonly projectRoot: string;
  private readonly logger: Logger;
  private readonly maxTasks: number;
  private readonly tasks = new Map<string, TaskRecord>();
  private readonly idempotency = new Map<string, string>();

  constructor(options: TaskTrackerOptions) {
    this.client = options.client;
    this.projectRoot = options.projectRoot;
    this.logger = options.logger;
    this.maxTasks = options.maxTasks ?? DEFAULT_MAX_TASKS;
  }

  private ensureSession(session: OpencodeSession): void {
    if (session.location.directory !== this.projectRoot) {
      throw new ConflictError("OpenCode session is outside the configured project root");
    }
  }

  private record(task: TaskRecord): TaskRecord {
    this.tasks.set(task.taskId, task);
    this.prune();
    return task;
  }

  private prune(): void {
    if (this.tasks.size <= this.maxTasks) return;
    const terminal = [...this.tasks.values()]
      .filter((task) => task.status === "completed" || task.status === "failed" || task.status === "cancelled")
      .sort((a, b) => a.createdAt - b.createdAt);
    for (const task of terminal) {
      if (this.tasks.size <= this.maxTasks) break;
      this.tasks.delete(task.taskId);
      if (task.idempotencyKey !== undefined) this.idempotency.delete(task.idempotencyKey);
    }
  }

  async submit(input: { sessionId: string; text: string; idempotencyKey?: string }): Promise<TaskRecord> {
    const trimmed = input.text.trim();
    if (trimmed.length === 0) throw new ConflictError("Task text must not be empty");
    if (input.idempotencyKey !== undefined) {
      const existingId = this.idempotency.get(input.idempotencyKey);
      if (existingId !== undefined) {
        const existing = this.tasks.get(existingId);
        if (existing !== undefined && existing.sessionId === input.sessionId && existing.text === trimmed) return existing;
        throw new ConflictError("Idempotency key was reused with different task content");
      }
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
    };
    if (input.idempotencyKey !== undefined) this.idempotency.set(input.idempotencyKey, task.taskId);
    this.record(task);
    this.logger.info("bridge.task.submitted", { taskId: task.taskId, sessionId: task.sessionId });
    return task;
  }

  async get(taskId: string): Promise<TaskRecord> {
    const task = this.tasks.get(taskId);
    if (task === undefined) throw new NotFoundError("Task was not found");
    return this.refresh(task);
  }

  async refresh(task: TaskRecord): Promise<TaskRecord> {
    if (task.status === "completed" || task.status === "failed" || task.status === "cancelled") return task;
    let session: OpencodeSession;
    try {
      session = await this.client.getSession(task.sessionId);
    } catch (error) {
      const updated: TaskRecord = { ...task, status: "unknown", updatedAt: Date.now(), error: "OpenCode session unavailable" };
      this.tasks.set(task.taskId, updated);
      return updated;
    }
    this.ensureSession(session);
    const outcome = outcomeOf(session);
    if (outcome !== undefined) {
      const messages = await this.client.listMessages(task.sessionId, 100);
      const finalText = extractAssistantText(messages.data);
      const updated: TaskRecord = {
        ...task,
        status: statusFromOutcome(outcome),
        outcome,
        finalText: finalText.length > 0 ? finalText : undefined,
        updatedAt: Date.now(),
      };
      this.tasks.set(task.taskId, updated);
      this.logger.info("bridge.task.terminal", { taskId: task.taskId, status: updated.status });
      return updated;
    }

    // The session may still be busy. Use the experimental long-poll endpoint with a
    // short budget so status reads do not block the MCP request indefinitely.
    const done = await this.client.wait(task.sessionId, 1_500);
    if (done) {
      const latest = await this.client.getSession(task.sessionId).catch(() => session);
      const latestOutcome = outcomeOf(latest);
      if (latestOutcome !== undefined) {
        const messages = await this.client.listMessages(task.sessionId, 100);
        const finalText = extractAssistantText(messages.data);
        const updated: TaskRecord = {
          ...task,
          status: statusFromOutcome(latestOutcome),
          outcome: latestOutcome,
          finalText: finalText.length > 0 ? finalText : undefined,
          updatedAt: Date.now(),
        };
        this.tasks.set(task.taskId, updated);
        return updated;
      }
    }
    const updated: TaskRecord = { ...task, status: "running", updatedAt: Date.now() };
    this.tasks.set(task.taskId, updated);
    return updated;
  }

  async refreshAll(): Promise<void> {
    const pending = [...this.tasks.values()].filter(
      (task) => task.status !== "completed" && task.status !== "failed" && task.status !== "cancelled",
    );
    await Promise.allSettled(pending.map((task) => this.refresh(task)));
  }

  async cancel(taskId: string): Promise<TaskRecord> {
    const task = this.tasks.get(taskId);
    if (task === undefined) throw new NotFoundError("Task was not found");
    const current = await this.refresh(task);
    if (current.status === "completed" || current.status === "failed" || current.status === "cancelled") {
      return current;
    }
    await this.client.interrupt(current.sessionId);
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      const updated = await this.refresh(current);
      if (updated.status === "cancelled" || updated.status === "completed" || updated.status === "failed") {
        this.logger.info("bridge.task.cancelled", { taskId: updated.taskId, status: updated.status });
        return updated;
      }
    }
    const updated: TaskRecord = { ...current, status: "unknown", updatedAt: Date.now(), error: "Cancellation was requested but completion was not observed" };
    this.tasks.set(taskId, updated);
    return updated;
  }
}
