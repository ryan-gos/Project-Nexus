import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import {
  AgentError,
  AgentEventTypes,
  AgentStates,
  ErrorCodes,
  NexusError,
  SessionError,
  SessionEventTypes,
  SessionStatuses,
  ToolPermissions,
  type AgentDescriptor,
  type AgentExecutionContext,
  type AgentResponse,
  type AgentRunHandle,
  type AgentTaskInput,
  type AgentTaskOutput,
  type AgentToolSpec,
  type ResumeOptions,
  type ResumeResult,
  type SessionCheckpoint,
  type SessionDescriptor,
  type SessionMessage,
  type SessionStore,
} from "@nexus/contracts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

async function contractSource(file: string): Promise<string> {
  return await readFile(join(repoRoot, "packages", "contracts", "src", file), "utf8");
}

function fromSpecifiers(source: string): string[] {
  const specifiers: string[] = [];
  for (const match of source.matchAll(/\bfrom\s+["']([^"']+)["']/g)) {
    specifiers.push(match[1] ?? "");
  }
  return specifiers;
}

describe("Wave 02-A runtime contract additions", () => {
  it("adds AgentError and SessionError over the existing reserved codes", () => {
    const cause = new Error("root cause");
    const agentError = new AgentError("agent failed", {
      details: { category: "agent-failed", runId: "run-1" },
      retryable: true,
      cause,
    });
    assert.ok(agentError instanceof Error);
    assert.ok(agentError instanceof NexusError);
    assert.equal(agentError.name, "AgentError");
    assert.equal(agentError.code, ErrorCodes.AGENT);
    assert.equal(agentError.code, "NEXUS_AGENT");
    assert.equal(agentError.retryable, true);
    assert.deepEqual(agentError.details, { category: "agent-failed", runId: "run-1" });
    assert.equal(agentError.cause, cause);
    const serializedAgent = agentError.toJSON();
    assert.equal(serializedAgent.name, "AgentError");
    assert.equal(serializedAgent.code, "NEXUS_AGENT");
    assert.equal(serializedAgent.cause?.message, "root cause");

    const sessionError = new SessionError("session failed", {
      details: { category: "not-found", sessionId: "session-1" },
    });
    assert.ok(sessionError instanceof Error);
    assert.ok(sessionError instanceof NexusError);
    assert.equal(sessionError.name, "SessionError");
    assert.equal(sessionError.code, ErrorCodes.SESSION);
    assert.equal(sessionError.code, "NEXUS_SESSION");
    assert.equal(sessionError.retryable, false);
    assert.deepEqual(sessionError.details, { category: "not-found", sessionId: "session-1" });
    const serializedSession = sessionError.toJSON();
    assert.equal(serializedSession.name, "SessionError");
    assert.equal(serializedSession.code, "NEXUS_SESSION");

    // The reserved codes themselves are unchanged.
    assert.equal(ErrorCodes.AGENT, "NEXUS_AGENT");
    assert.equal(ErrorCodes.SESSION, "NEXUS_SESSION");
  });

  it("exposes the additive agent runtime declarations", () => {
    assert.deepEqual([...AgentStates], ["created", "running", "succeeded", "failed", "cancelled"]);
    assert.equal(new Set(AgentStates).size, AgentStates.length);
    assert.deepEqual([...ToolPermissions], ["allow", "deny", "ask"]);

    const tool: AgentToolSpec = { name: "read_file", permission: "ask", description: "Read a file" };
    const taskInput: AgentTaskInput = {
      task: "summarize",
      variables: { tone: "brief" },
      tools: [tool],
      metadata: { trace: "t1" },
    };
    const taskOutput: AgentTaskOutput = {
      output: "done",
      finishReason: "stop",
      usage: { totalTokens: 3 },
    };
    assert.equal(taskInput.tools?.[0]?.permission, "ask");
    assert.equal(taskOutput.finishReason, "stop");

    const controller = new AbortController();
    const context: AgentExecutionContext = {
      runId: "run-1",
      agentId: "agent.echo",
      sessionId: "session-1",
      signal: controller.signal,
      services: Object.freeze({ logger: "stub" }),
      metadata: { attempt: 1 },
    };
    assert.equal(context.sessionId, "session-1");
    assert.equal(context.signal, controller.signal);
    assert.equal(context.runId, "run-1");

    // A baseline descriptor without contractVersion stays valid (additive optional field).
    const baselineDescriptor: AgentDescriptor = {
      id: "agent.echo",
      name: "Echo",
      version: "1.0.0",
      capabilities: [{ id: "chat.completion", version: "1.0.0" }],
    };
    const versionedDescriptor: AgentDescriptor = { ...baselineDescriptor, contractVersion: "1.0.0" };
    assert.equal(versionedDescriptor.contractVersion, "1.0.0");
    assert.equal("contractVersion" in baselineDescriptor, false);

    const response: AgentResponse = { output: "ok", finishReason: "stop" };
    const handle: AgentRunHandle = {
      runId: "run-1",
      state: () => "created",
      cancel: () => undefined,
      result: () => Promise.resolve(response),
    };
    assert.equal(handle.state(), "created");
    assert.equal(handle.runId, "run-1");

    assert.deepEqual(
      { ...AgentEventTypes },
      {
        RunStarted: "nexus.agent.run.started",
        RunSucceeded: "nexus.agent.run.succeeded",
        RunFailed: "nexus.agent.run.failed",
        RunCancelled: "nexus.agent.run.cancelled",
      },
    );
    for (const value of Object.values(AgentEventTypes)) {
      assert.match(value, /^nexus\.agent\.run\.[a-z]+$/);
    }
    assert.equal(new Set(Object.values(AgentEventTypes)).size, Object.values(AgentEventTypes).length);
  });

  it("exposes the additive session runtime declarations", () => {
    assert.deepEqual([...SessionStatuses], ["active", "archived", "deleted"]);
    assert.equal(new Set(SessionStatuses).size, SessionStatuses.length);

    const baselineDescriptor: SessionDescriptor = {
      id: "session-1",
      createdAt: "2026-12-26T00:00:00.000Z",
      updatedAt: "2026-12-26T00:00:00.000Z",
      metadata: {},
    };
    assert.equal("status" in baselineDescriptor, false);
    const activeDescriptor: SessionDescriptor = { ...baselineDescriptor, status: "active" };
    assert.equal(activeDescriptor.status, "active");

    const baselineMessage: SessionMessage = {
      id: "message-1",
      sessionId: "session-1",
      role: "user",
      content: "hello",
      createdAt: "2026-12-26T00:00:00.000Z",
    };
    assert.equal("sequence" in baselineMessage, false);
    const correlatedMessage: SessionMessage = {
      ...baselineMessage,
      sequence: 1,
      runId: "run-1",
      correlationId: "corr-1",
      causationId: "cause-1",
      eventId: "event-1",
    };
    assert.equal(correlatedMessage.sequence, 1);

    const checkpoint: SessionCheckpoint = {
      id: "checkpoint-1",
      sessionId: "session-1",
      sequence: 1,
      createdAt: "2026-12-26T00:00:01.000Z",
      state: { turn: 1 },
      metadata: { label: "manual" },
    };
    const options: ResumeOptions = { checkpointId: checkpoint.id, fromSequence: 0 };
    const result: ResumeResult = {
      session: activeDescriptor,
      checkpoint,
      messages: [correlatedMessage],
      nextSequence: 2,
    };
    assert.equal(options.checkpointId, "checkpoint-1");
    assert.equal(result.nextSequence, 2);

    // A store implementing only the six required methods still satisfies SessionStore.
    const baselineStore: SessionStore = {
      create: () => Promise.resolve(activeDescriptor),
      get: () => Promise.resolve(undefined),
      list: () => Promise.resolve([]),
      appendMessage: () => Promise.resolve(correlatedMessage),
      messages: () => Promise.resolve([]),
      delete: () => Promise.resolve(false),
    };
    assert.equal(baselineStore.listCheckpoints, undefined);
    assert.equal(baselineStore.saveCheckpoint, undefined);
    assert.equal(baselineStore.resume, undefined);

    const resumable: SessionStore = {
      ...baselineStore,
      listCheckpoints: () => Promise.resolve([checkpoint]),
      saveCheckpoint: () => Promise.resolve(checkpoint),
      resume: () => Promise.resolve(result),
    };
    assert.equal(typeof resumable.resume, "function");

    assert.deepEqual(
      { ...SessionEventTypes },
      {
        Created: "nexus.session.created",
        Archived: "nexus.session.archived",
        MessageAppended: "nexus.session.message.appended",
        CheckpointSaved: "nexus.session.checkpoint.saved",
        Resumed: "nexus.session.resumed",
      },
    );
    for (const value of Object.values(SessionEventTypes)) {
      assert.match(value, /^nexus\.session\.[a-z.]+$/);
    }
    assert.equal(new Set(Object.values(SessionEventTypes)).size, Object.values(SessionEventTypes).length);
  });

  it("keeps contract imports additive and direction-safe", async () => {
    const sessionSource = await contractSource("session.ts");
    assert.deepEqual(fromSpecifiers(sessionSource), [], "session.ts must not import any module");
    assert.equal(/^\s*import\b/m.test(sessionSource), false, "session.ts must not declare imports");

    const agentSource = await contractSource("agent.ts");
    const agentSpecifiers = fromSpecifiers(agentSource).sort();
    assert.deepEqual(agentSpecifiers, ["./logger.js", "./provider.js", "./version.js"]);
    for (const line of agentSource.split(/\r?\n/)) {
      if (/^\s*import\b/.test(line)) {
        assert.match(line, /^\s*import\s+type\b/, "agent.ts imports must stay type-only");
      }
    }
  });

  it("declares the new contract members as additive/optional", async () => {
    const agentSource = await contractSource("agent.ts");
    const sessionSource = await contractSource("session.ts");

    assert.match(agentSource, /contractVersion\?:\s*SemVer;/);
    assert.match(agentSource, /export interface AgentRunHandle\b/);
    assert.match(agentSource, /export interface AgentExecutionContext\b/);
    assert.match(agentSource, /export interface AgentTaskInput\b/);
    assert.match(agentSource, /export interface AgentTaskOutput\b/);

    assert.match(sessionSource, /status\?:\s*SessionStatus;/);
    assert.match(sessionSource, /sequence\?:\s*number;/);
    assert.match(sessionSource, /listCheckpoints\?\(sessionId: string\)/);
    assert.match(sessionSource, /saveCheckpoint\?\(checkpoint: SessionCheckpoint\)/);
    assert.match(sessionSource, /resume\?\(sessionId: string, options\?: ResumeOptions\)/);
    assert.match(sessionSource, /export interface SessionCheckpoint\b/);
    assert.match(sessionSource, /export interface ResumeResult\b/);
  });
});
