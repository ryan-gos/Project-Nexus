import { createHash } from "node:crypto";
import {
  ConflictError,
  NotFoundError,
  type Logger,
} from "@nexus/contracts";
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
  const ordered = [...messages].sort((a, b) => (a.time?.created ?? 0) - (b.time?.created ?? 0));
  const index = ordered.findIndex((message) => message.type === "user" && message.id === userMessageId);
  if (index < 0) return { status: "unknown" };

  const userCreated = ordered[index]?.time?.created ?? 0;
  const assistantCandidates = ordered
    .slice(index + 1)
    .filter((message) => message.type === "assistant" && (message.time?.created ?? 0) >= userCreated);
  if (assistantCandidates.length === 0) return { status: "unknown" };

  // For a single prompt turn, there is exactly one contiguous assistant window.
  // If multiple assistant messages exist, we require an idle terminal before the
  // next user message and take the last assistant in that window.
  const nextUser = ordered.slice(index + 1).find((message) => message.type === "user");
  const nextUserCreated = nextUser?.time?.created ?? Number.POSITIVE_INFINITY;
  const turnMessages = ordered
    .slice(index + 1)
    .filter((message) => (message.time?.created ?? 0) < nextUserCreated);
  const idleTerminals = turnMessages.filter(
    (message) => message.type === "idle" && idleOutcome(message) !== undefined,
  );
  if (idleTerminals.length > 1) return { status: "unknown" };
  const terminal =
    idleTerminals[0] ??
    turnMessages
      .slice()
      .reverse()
      .find((message) => message.type === "assistant" && message.finish === "error");
  if (terminal === undefined) return { status: "unknown" };

  const idle = idleOutcome(terminal);
  if (idle !== undefined) {
    const finalAssistant = turnMessages
      .filter((message) => message.type === "assistant")
      .slice()
      .reverse()[0];
    const finalText = finalAssistant === undefined ? "" : assistantText(finalAssistant);
    return {
      status: statusFromOutcome(idle),
      outcome: idle,
      finalText: finalText.length > 0 ? finalText : undefined,
    };
  }

  return { status: "failed", outcome: "failed" };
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

    const session = await this.client.getSession(input.sessionId);
    this.ensureSession(session);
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
    if (input.idempotencyKey !== undefined) this.idempotency.set(input.idempotencyKey, task.taskId);
    this.record(task);
    this.logger.info("bridge.task.submitted", { taskId: task.taskId, sessionId: task.sessionId });
    return task;
  }

  async get(taskId: string): Promise<TaskRecord> {
    const task = this.tasks.get(taskId);
    if (task === undefined) throw new NotFoundError("Task was not found after Bridge restart; task tracking is in-memory");
    return this.refresh(task);
  }

  async refresh(task: TaskRecord): Promise<TaskRecord> {
    if (task.status === "completed" || task.status === "failed" || task.status === "cancelled") return task;
    let session: OpencodeSession;
    try {
      session = await this.client.getSession(task.sessionId);
    } catch {
      const updated: TaskRecord = { ...task, status: "unknown", updatedAt: Date.now(), error: "OpenCode session unavailable" };
      this.tasks.set(task.taskId, updated);
      return updated;
    }
    this.ensureSession(session);

    const page = await this.client.listMessages(task.sessionId, 200).catch(() => undefined);
    if (page !== undefined) {
      const correlated = correlateTaskResult(page.data, task.taskId);
      if (correlated.status === "completed" || correlated.status === "failed" || correlated.status === "cancelled") {
        const updated: TaskRecord = {
          ...task,
          status: correlated.status,
          correlation: "correlated",
          outcome: correlated.outcome,
          finalText: correlated.finalText,
          updatedAt: Date.now(),
        };
        this.tasks.set(task.taskId, updated);
        this.logger.info("bridge.task.terminal", { taskId: task.taskId, status: updated.status });
        return updated;
      }
    }

    const done = await this.client.wait(task.sessionId, 1_500).catch(() => false);
    if (done) {
      const latestPage = await this.client.listMessages(task.sessionId, 200).catch(() => undefined);
      if (latestPage !== undefined) {
        const correlated = correlateTaskResult(latestPage.data, task.taskId);
        if (correlated.status === "completed" || correlated.status === "failed" || correlated.status === "cancelled") {
          const updated: TaskRecord = {
            ...task,
            status: correlated.status,
            correlation: "correlated",
            outcome: correlated.outcome,
            finalText: correlated.finalText,
            updatedAt: Date.now(),
          };
          this.tasks.set(task.taskId, updated);
          return updated;
        }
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
    if (task === undefined) throw new NotFoundError("Task was not found after Bridge restart; task tracking is in-memory");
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
