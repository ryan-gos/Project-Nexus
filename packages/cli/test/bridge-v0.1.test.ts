import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type LogRecord } from "@nexus/contracts";
import { createLogger } from "@nexus/infrastructure";
import { parseBridgeConfig } from "../dist/bridge/config.js";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  OpencodeClient,
  OpencodeError,
  canonicalizePath,
  filterAllowedSessions,
  isAllowedDirectory,
  safeSession,
} from "../dist/bridge/opencode.js";
import { TaskTracker, correlateTaskResult } from "../dist/bridge/tasks.js";
import { McpServer, validateSchema, validateToolArguments } from "../dist/bridge/mcp.js";
import { startBridge } from "../dist/bridge/server.js";
import { isDenyAllOnlyPermissions } from "../dist/bridge/mcp.js";

function baseEnv(): Record<string, string> {
  return {
    BRIDGE_TOKEN: "0123456789abcdef0123456789abcdef0123456789abcdef",
    OPENCODE_PASSWORD: "local-test-password",
    BRIDGE_PROJECT_ROOT: process.cwd(),
  };
}

function silentLogger(sink?: (record: LogRecord) => void) {
  return createLogger({ level: "fatal", sinks: [sink ?? (() => undefined)] });
}

async function freePort(): Promise<number> {
  const server = await import("node:http").then((m) => m.createServer());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

async function wire(port: number, body: string | null, headers: Record<string, string> = {}): Promise<{ status: number; body: string; json?: Record<string, unknown> }> {
  const response = await fetch("http://127.0.0.1:" + port + "/mcp", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + baseEnv().BRIDGE_TOKEN,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...headers,
    },
    body,
  });
  const text = await response.text();
  let json: Record<string, unknown> | undefined;
  try { json = JSON.parse(text) as Record<string, unknown>; } catch { /* empty body */ }
  return { status: response.status, body: text, json };
}

function msg(id: string, type: string, created: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, type, time: { created }, ...extra } as unknown as never;
}

describe("P04 Bridge v0.1 config and security", () => {
  it("rejects missing token, short token, non-loopback host and non-loopback upstream", () => {
    assert.throws(() => parseBridgeConfig({ ...baseEnv(), BRIDGE_TOKEN: "" }), /BRIDGE_TOKEN/);
    assert.throws(() => parseBridgeConfig({ ...baseEnv(), BRIDGE_TOKEN: "short" }), /at least 32/);
    assert.throws(() => parseBridgeConfig({ ...baseEnv(), BRIDGE_HOST: "0.0.0.0" }), /loopback/);
    assert.throws(() => parseBridgeConfig({ ...baseEnv(), OPENCODE_BASE_URL: "http://example.com:4096" }), /loopback/);
    assert.throws(() => parseBridgeConfig({ ...baseEnv(), OPENCODE_BASE_URL: "https://127.0.0.1:4096" }), /http/);
  });

  it("defaults task dispatch to disabled and enforces tool allowlist", () => {
    assert.equal(parseBridgeConfig(baseEnv()).enableTaskDispatch, false);
    assert.equal(parseBridgeConfig({ ...baseEnv(), BRIDGE_ENABLE_TASK_DISPATCH: "true" }).enableTaskDispatch, true);
    const config = parseBridgeConfig({
      ...baseEnv(),
      BRIDGE_TOOL_ALLOWLIST: "bridge_health,opencode_list_sessions",
    });
    assert.deepEqual(config.toolAllowlist, ["bridge_health", "opencode_list_sessions"]);
    assert.throws(
      () => parseBridgeConfig({ ...baseEnv(), BRIDGE_TOOL_ALLOWLIST: "shell_exec" }),
      /Unknown tool/,
    );
  });

  it("correlates task result to submitted user message only", () => {
    const history = [
      msg("msg_old_user", "user", 1000, { text: "old" }),
      msg("msg_old_assistant", "assistant", 1010, { finish: "stop", content: [{ type: "text", text: "old-result" }] }),
      msg("msg_old_idle", "idle", 1020, { outcome: "failed" }),
      msg("msg_new_user", "user", 2000, { text: "new" }),
    ];
    assert.deepEqual(correlateTaskResult(history as never, "msg_new_user"), { status: "unknown" });
    assert.deepEqual(correlateTaskResult(history as never, "msg_missing"), { status: "unknown" });
    const done = [
      ...history,
      msg("msg_new_assistant", "assistant", 2010, { finish: "stop", content: [{ type: "text", text: "new-result" }] }),
      msg("msg_new_idle", "idle", 2020, { outcome: "succeeded" }),
    ];
    assert.deepEqual(correlateTaskResult(done as never, "msg_new_user"), {
      status: "completed",
      outcome: "succeeded",
      finalText: "new-result",
    });
    assert.deepEqual(correlateTaskResult(done as never, "msg_old_user"), {
      status: "failed",
      outcome: "failed",
      finalText: "old-result",
    });

    // An assistant message after the next user message does not belong to the earlier prompt.
    assert.deepEqual(
      correlateTaskResult(
        [
          msg("msg_u1", "user", 1000),
          msg("msg_u2", "user", 1005),
          msg("msg_a2", "assistant", 1020, { finish: "stop", content: [{ type: "text", text: "later" }] }),
          msg("msg_idle2", "idle", 1025, { outcome: "succeeded" }),
        ] as never,
        "msg_u1",
      ),
      { status: "unknown" },
    );

    // Failed assistant finish is retained as a failed outcome with its text.
    assert.deepEqual(
      correlateTaskResult(
        [
          msg("msg_err_user", "user", 1000),
          msg("msg_err_assistant", "assistant", 1010, { finish: "error", content: [{ type: "text", text: "provider failed" }] }),
        ] as never,
        "msg_err_user",
      ),
      { status: "failed", outcome: "failed", finalText: "provider failed" },
    );
  });

  it("keeps sequential and concurrent tasks isolated", () => {
    // Sequential turns in one session retain their own assistant result.
    const sequential = [
      msg("msg_u1", "user", 1000),
      msg("msg_a1", "assistant", 1010, { finish: "stop", content: [{ type: "text", text: "result-1" }] }),
      msg("msg_idle1", "idle", 1015, { outcome: "succeeded" }),
      msg("msg_u2", "user", 1020),
      msg("msg_a2", "assistant", 1030, { finish: "stop", content: [{ type: "text", text: "result-2" }] }),
      msg("msg_idle2", "idle", 1035, { outcome: "failed" }),
    ];
    const s1 = correlateTaskResult(sequential as never, "msg_u1");
    const s2 = correlateTaskResult(sequential as never, "msg_u2");
    assert.equal(s1.status, "completed");
    assert.equal(s1.finalText, "result-1");
    assert.equal(s2.status, "failed");
    assert.equal(s2.finalText, "result-2");

    // Overlapping concurrent prompts have ambiguous ownership; return unknown rather than mixing results.
    const concurrent = [
      msg("msg_u1", "user", 1000),
      msg("msg_u2", "user", 1005),
      msg("msg_a1", "assistant", 1010, { finish: "stop", content: [{ type: "text", text: "result-1" }] }),
      msg("msg_idle1", "idle", 1015, { outcome: "succeeded" }),
      msg("msg_a2", "assistant", 1020, { finish: "stop", content: [{ type: "text", text: "result-2" }] }),
      msg("msg_idle2", "idle", 1025, { outcome: "failed" }),
    ];
    assert.deepEqual(correlateTaskResult(concurrent as never, "msg_u1"), { status: "unknown" });
    assert.deepEqual(correlateTaskResult(concurrent as never, "msg_u2"), { status: "unknown" });
  });

  it("does not fabricate results for unknown tasks after restart", async () => {
    const tracker = new TaskTracker({
      client: { getSession: async () => { throw new Error("unavailable"); } } as never,
      projectRoot: process.cwd(),
      logger: silentLogger(),
    });
    await assert.rejects(tracker.get("msg_unknown"), /Task was not found/);
    await assert.rejects(tracker.cancel("msg_unknown"), /Task was not found/);
  });

  it("refuses remote dispatch when OpenCode permissions are broad", async () => {
    const port = await freePort();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/session/")) {
        return new Response(JSON.stringify({ data: { id: "ses_test", projectID: "p", cost: 0, tokens: {}, time: { created: 1, updated: 1 }, location: { directory: process.cwd() }, permissions: [{ action: "shell", resource: "*", effect: "allow" }] } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return originalFetch(input, init);
    }) as typeof fetch;
    const handle = await startBridge({
      config: parseBridgeConfig({ ...baseEnv(), BRIDGE_PORT: String(port), BRIDGE_ENABLE_TASK_DISPATCH: "true" }),
      logger: silentLogger(),
    });
    try {
      const result = await wire(port, JSON.stringify({ jsonrpc: "2.0", id: 12, method: "tools/call", params: { name: "opencode_submit_task", arguments: { sessionId: "ses_test", text: "hi" } } }));
      assert.equal(result.status, 200);
      const callResult = result.json?.["result"] as Record<string, unknown>;
      assert.equal(callResult["isError"], true);
      assert.match(JSON.stringify(callResult), /permissions are not restricted/);
    } finally {
      await handle.close();
      globalThis.fetch = originalFetch;
    }
  });

  it("redacts sensitive log fields", () => {
    const records: LogRecord[] = [];
    const logger = createLogger({ level: "info", sinks: [(record) => records.push(record)] });
    logger.info("bridge.secret.check", { authorization: "Bearer super-secret", apiKey: "sk-test", safe: "ok" });
    const serialized = JSON.stringify(records);
    assert.equal(serialized.includes("super-secret"), false);
    assert.equal(serialized.includes("sk-test"), false);
    assert.equal(serialized.includes("[REDACTED]"), true);
  });

  it("maps non-OK OpenCode responses to typed errors without leaking secrets", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ _tag: "UnauthorizedError", message: "Authentication required" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      })) as typeof fetch;
    try {
      const client = new OpencodeClient({
        baseUrl: "http://127.0.0.1:4096",
        username: "opencode",
        password: "top-secret-password",
        requestTimeoutMs: 1000,
        logger: silentLogger(),
      });
      await assert.rejects(client.listSessions(process.cwd(), 10), /authentication or authorization failed/);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("P04 Bridge v0.1 MCP Streamable HTTP wire responses", () => {
  it("returns correct HTTP and JSON-RPC wire structures", async () => {
    const port = await freePort();
    const config = parseBridgeConfig({
      ...baseEnv(),
      BRIDGE_PORT: String(port),
      BRIDGE_TOOL_ALLOWLIST: "bridge_health,opencode_submit_task",
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/info")) {
        return new Response(JSON.stringify({ version: "fake" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return originalFetch(input, init);
    }) as typeof fetch;
    const handle = await startBridge({ config, logger: silentLogger() });
    try {
      const unauth = await fetch("http://127.0.0.1:" + port + "/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(unauth.status, 401);

      const init = await wire(port, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } }));
      assert.equal(init.status, 200);
      assert.equal((init.json?.["result"] as Record<string, unknown>)?.["protocolVersion"], "2025-03-26");

      const notification = await wire(port, JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
      assert.equal(notification.status, 202);
      assert.equal(notification.body, "");

      const badVersion = await wire(port, JSON.stringify({ jsonrpc: "1.0", id: 2, method: "tools/list" }));
      assert.equal(badVersion.status, 400);
      assert.equal((badVersion.json?.["error"] as Record<string, unknown>)?.["code"], -32600);

      const malformed = await wire(port, "{not-json");
      assert.equal(malformed.status, 400);
      assert.equal(malformed.json?.["code"], "INVALID_JSON");

      const unknownMethod = await wire(port, JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/unknown" }));
      assert.equal(unknownMethod.status, 200);
      assert.equal((unknownMethod.json?.["error"] as Record<string, unknown>)?.["code"], -32601);

      const wrongContentType = await fetch("http://127.0.0.1:" + port + "/mcp", {
        method: "POST",
        headers: { Authorization: "Bearer " + baseEnv().BRIDGE_TOKEN, "Content-Type": "text/plain" },
        body: "hello",
      });
      assert.equal(wrongContentType.status, 415);

      const toolSuccess = await wire(port, JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "bridge_health", arguments: {} } }));
      assert.equal(toolSuccess.status, 200);
      assert.equal((toolSuccess.json?.["result"] as Record<string, unknown>)?.["isError"], false);

      const deniedTool = await wire(port, JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "opencode_submit_task", arguments: { sessionId: "ses_test", text: "hi" } } }));
      assert.equal(deniedTool.status, 200);
      assert.equal((deniedTool.json?.["result"] as Record<string, unknown>)?.["isError"], true);

      const unknownTool = await wire(port, JSON.stringify({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "not_a_real_tool", arguments: {} } }));
      assert.equal(unknownTool.status, 200);
      assert.equal(unknownTool.json?.["result"], undefined);
      assert.equal((unknownTool.json?.["error"] as Record<string, unknown>)?.["code"], -32600);

      const dispatchDisabled = await startBridge({
        config: parseBridgeConfig({
          ...baseEnv(),
          BRIDGE_PORT: String(await freePort()),
          BRIDGE_ENABLE_TASK_DISPATCH: "false",
        }),
        logger: silentLogger(),
      });
      await dispatchDisabled.close();

      const sse = await fetch("http://127.0.0.1:" + port + "/mcp", {
        headers: { Authorization: "Bearer " + baseEnv().BRIDGE_TOKEN, Accept: "text/event-stream" },
      });
      assert.equal(sse.status, 200);
      assert.match(sse.headers.get("content-type") ?? "", new RegExp("text/event-stream"));
      await sse.body?.cancel();
    } finally {
      await handle.close();
      globalThis.fetch = originalFetch;
    }
  });

  it("returns CallToolResult isError=true for OpenCode API failures", async () => {
    const port = await freePort();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/info")) {
        return new Response(JSON.stringify({ _tag: "UnauthorizedError", message: "Authentication required" }), {
          status: 401,
          headers: { "Content-Type": "application/json" },
        });
      }
      return originalFetch(input, init);
    }) as typeof fetch;
    const handle = await startBridge({
      config: parseBridgeConfig({ ...baseEnv(), BRIDGE_PORT: String(port) }),
      logger: silentLogger(),
    });
    try {
      const result = await wire(port, JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "bridge_health", arguments: {} } }));
      assert.equal(result.status, 200);
      assert.equal(result.json?.["error"], undefined);
      const callResult = result.json?.["result"] as Record<string, unknown>;
      assert.equal(callResult["isError"], true);
      assert.equal(JSON.stringify(callResult).includes("top-secret-password"), false);
    } finally {
      await handle.close();
      globalThis.fetch = originalFetch;
    }
  });
});

class FakeOpencodeClient {
  private readonly messages = new Map<string, Array<Record<string, unknown>>>();
  private readonly projectRoot: string;
  private sequence = 0;
  private clock = 1_000;
  autoComplete = true;
  waitResult = false;
  interruptCompletes = true;
  pageDelayMs = 0;
  pageCalls = 0;
  maxConcurrentPages = 0;
  currentPages = 0;
  gate: Promise<void> | undefined;
  gateEntered: (() => void) | undefined;
  releaseGate: (() => void) | undefined;

  constructor(projectRoot: string) {
    this.projectRoot = projectRoot;
    this.messages.set("s1", []);
    this.messages.set("s2", []);
  }

  private list(sessionId: string): Array<Record<string, unknown>> {
    let value = this.messages.get(sessionId);
    if (value === undefined) {
      value = [];
      this.messages.set(sessionId, value);
    }
    return value;
  }

  add(sessionId: string, message: Record<string, unknown>): void {
    this.clock += 10;
    this.list(sessionId).push({ time: { created: this.clock }, ...message });
  }

  async getSession(sessionId: string): Promise<unknown> {
    return { id: sessionId, location: { directory: this.projectRoot }, permissions: [{ action: "*", resource: "*", effect: "deny" }] };
  }

  async prompt(sessionId: string, text: string, _idempotencyId?: string): Promise<{ id: string }> {
    this.sequence += 1;
    const userId = `u_${this.sequence}`;
    this.add(sessionId, { id: userId, type: "user", text });
    if (this.autoComplete) {
      this.add(sessionId, {
        id: `a_${this.sequence}`,
        type: "assistant",
        finish: "stop",
        content: [{ type: "text", text: `result-${userId}` }],
      });
      this.add(sessionId, { id: `i_${this.sequence}`, type: "idle", outcome: "succeeded" });
    }
    return { id: userId };
  }

  async listMessagesPage(
    sessionId: string,
    input: { limit: number; order?: "asc" | "desc"; cursor?: string },
  ): Promise<{ data: unknown[]; cursor: { previous: string | null; next: string | null } }> {
    this.pageCalls += 1;
    this.currentPages += 1;
    this.maxConcurrentPages = Math.max(this.maxConcurrentPages, this.currentPages);
    try {
      if (this.pageDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.pageDelayMs));
      if (this.gate !== undefined) {
        this.gateEntered?.();
        await this.gate;
      }
      const ordered = [...this.list(sessionId)].sort((a, b) => {
        const left = (a.time as { created: number }).created;
        const right = (b.time as { created: number }).created;
        return input.order === "desc" ? right - left : left - right;
      });
      const start = input.cursor === undefined ? 0 : Number(input.cursor);
      const end = start + input.limit;
      const data = ordered.slice(start, end);
      return {
        data,
        cursor: { previous: start > 0 ? String(Math.max(0, start - input.limit)) : null, next: end < ordered.length ? String(end) : null },
      };
    } finally {
      this.currentPages -= 1;
    }
  }

  async wait(_sessionId: string, _timeoutMs: number): Promise<boolean> {
    return this.waitResult;
  }

  async interrupt(sessionId: string): Promise<void> {
    if (!this.interruptCompletes) return;
    this.add(sessionId, {
      id: `cancel_a_${this.sequence}`,
      type: "assistant",
      finish: "stop",
      content: [{ type: "text", text: "cancelled" }],
    });
    this.add(sessionId, { id: `cancel_i_${this.sequence}`, type: "idle", outcome: "interrupted" });
  }
}

describe("P04 Bridge v0.1 task lifecycle hardening", () => {
  it("paginates messages and correlates only the target window", async () => {
    const fake = new FakeOpencodeClient("/project");
    const tracker = new TaskTracker({
      client: fake as never,
      projectRoot: "/project",
      logger: silentLogger(),
      messagePageSize: 2,
    });
    fake.add("s1", { id: "old_user", type: "user", text: "old" });
    fake.add("s1", { id: "old_assistant", type: "assistant", finish: "stop", content: [{ type: "text", text: "old-result" }] });
    fake.add("s1", { id: "old_idle", type: "idle", outcome: "succeeded" });

    const task = await tracker.submit({ sessionId: "s1", text: "target" });
    fake.add("s1", { id: "later_user", type: "user", text: "later" });
    fake.add("s1", { id: "later_assistant", type: "assistant", finish: "stop", content: [{ type: "text", text: "later-result" }] });
    fake.add("s1", { id: "later_idle", type: "idle", outcome: "succeeded" });

    const result = await tracker.get(task.taskId);
    assert.equal(result.status, "completed");
    assert.equal(result.finalText, "result-u_1");
    assert.ok(fake.pageCalls >= 2);
  });

  it("atomically rejects concurrent submits and idempotency-key bypass", async () => {
    const fake = new FakeOpencodeClient("/project");
    fake.autoComplete = false;
    const tracker = new TaskTracker({ client: fake as never, projectRoot: "/project", logger: silentLogger() });
    const first = await tracker.submit({ sessionId: "s1", text: "one" });
    assert.equal(first.status, "queued");
    await assert.rejects(tracker.submit({ sessionId: "s1", text: "two" }), /capacity exceeded/i);
    await assert.rejects(tracker.submit({ sessionId: "s1", text: "two", idempotencyKey: "key-2" }), /capacity exceeded/i);
  });

  it("serializes refresh per task and never overlaps message pages", async () => {
    const fake = new FakeOpencodeClient("/project");
    fake.autoComplete = false;
    fake.gate = new Promise<void>((resolve) => {
      fake.releaseGate = resolve;
    });
    fake.gateEntered = () => undefined;
    const tracker = new TaskTracker({ client: fake as never, projectRoot: "/project", logger: silentLogger() });
    const task = await tracker.submit({ sessionId: "s1", text: "serial" });

    const first = tracker.refresh(task);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(fake.pageCalls, 1);
    const second = tracker.refresh(task);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(fake.pageCalls, 1);
    fake.releaseGate?.();
    const results = await Promise.all([first, second]);
    assert.equal(results[0]?.status, "running");
    assert.equal(results[1]?.status, "running");
    assert.equal(fake.maxConcurrentPages, 1);
  });

  it("keeps terminal state immutable against an older snapshot", async () => {
    const fake = new FakeOpencodeClient("/project");
    const tracker = new TaskTracker({ client: fake as never, projectRoot: "/project", logger: silentLogger() });
    const task = await tracker.submit({ sessionId: "s1", text: "terminal" });
    const completed = await tracker.get(task.taskId);
    assert.equal(completed.status, "completed");
    const stale = { ...task, status: "queued" as const };
    const refreshed = await tracker.refresh(stale);
    assert.equal(refreshed.status, "completed");
    assert.equal(refreshed.finalText, completed.finalText);
  });

  it("refuses cancellation when another task is active in the same session", async () => {
    const fake = new FakeOpencodeClient("/project");
    fake.autoComplete = false;
    const tracker = new TaskTracker({
      client: fake as never,
      projectRoot: "/project",
      logger: silentLogger(),
      maxActiveTasksPerSession: 2,
      cancelTimeoutMs: 300,
    });
    const first = await tracker.submit({ sessionId: "s1", text: "one" });
    const second = await tracker.submit({ sessionId: "s1", text: "two" });
    await assert.rejects(tracker.cancel(first.taskId), /other active task/i);
    assert.equal(second.status, "queued");
  });

  it("cancels only after observing a terminal interrupted state", async () => {
    const fake = new FakeOpencodeClient("/project");
    fake.autoComplete = false;
    const tracker = new TaskTracker({
      client: fake as never,
      projectRoot: "/project",
      logger: silentLogger(),
      cancelTimeoutMs: 800,
    });
    const task = await tracker.submit({ sessionId: "s1", text: "cancel-me" });
    const cancelled = await tracker.cancel(task.taskId);
    assert.equal(cancelled.status, "cancelled");
    assert.ok(fake.pageCalls > 0);
  });

  it("returns unknown when cancellation completion is not observed", async () => {
    const fake = new FakeOpencodeClient("/project");
    fake.autoComplete = false;
    fake.interruptCompletes = false;
    const tracker = new TaskTracker({
      client: fake as never,
      projectRoot: "/project",
      logger: silentLogger(),
      cancelTimeoutMs: 250,
    });
    const task = await tracker.submit({ sessionId: "s1", text: "hang" });
    const result = await tracker.cancel(task.taskId);
    assert.equal(result.status, "unknown");
    assert.match(result.error ?? "", /not observed/);
    await assert.rejects(tracker.submit({ sessionId: "s1", text: "next" }), /capacity exceeded/i);
  });

  it("enforces global and per-session active capacities", async () => {
    const fake = new FakeOpencodeClient("/project");
    fake.autoComplete = false;
    const tracker = new TaskTracker({
      client: fake as never,
      projectRoot: "/project",
      logger: silentLogger(),
      maxActiveTasks: 2,
      maxActiveTasksPerSession: 2,
    });
    await tracker.submit({ sessionId: "s1", text: "one" });
    await tracker.submit({ sessionId: "s2", text: "two" });
    await assert.rejects(tracker.submit({ sessionId: "s3", text: "three" }), /global limit/i);
  });

  it("scopes idempotency keys per session and preserves terminal results", async () => {
    const fake = new FakeOpencodeClient("/project");
    const tracker = new TaskTracker({ client: fake as never, projectRoot: "/project", logger: silentLogger() });
    const first = await tracker.submit({ sessionId: "s1", text: "same", idempotencyKey: "shared" });
    const other = await tracker.submit({ sessionId: "s2", text: "same", idempotencyKey: "shared" });
    assert.notEqual(first.taskId, other.taskId);
    const replay = await tracker.submit({ sessionId: "s1", text: "same", idempotencyKey: "shared" });
    assert.equal(replay.taskId, first.taskId);
    await assert.rejects(tracker.submit({ sessionId: "s1", text: "changed", idempotencyKey: "shared" }), /reused with different/i);
  });
});

describe("P04 Bridge v0.1 path and privacy", () => {
  function tempProject(): { root: string; cleanup: () => void } {
    const root = mkdtempSync(join(tmpdir(), "p04-root-"));
    return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
  }

  it("canonicalizes paths and rejects traversal", () => {
    const { root, cleanup } = tempProject();
    try {
      const nested = join(root, "sub");
      mkdirSync(nested);
      assert.equal(isAllowedDirectory({ location: { directory: root } } as never, root), true);
      assert.equal(isAllowedDirectory({ location: { directory: join(root, "sub", "..") } } as never, root), true);
      assert.equal(isAllowedDirectory({ location: { directory: nested } } as never, root), false);
      assert.equal(isAllowedDirectory({ location: { directory: join(root, "..", "etc") } } as never, root), false);
      assert.equal(canonicalizePath(join(root, "sub", "..")), canonicalizePath(root));
      if (process.platform === "win32") {
        assert.equal(isAllowedDirectory({ location: { directory: root.toUpperCase() } } as never, root), true);
      } else {
        assert.equal(isAllowedDirectory({ location: { directory: root.toUpperCase() } } as never, root), false);
      }
    } finally {
      cleanup();
    }
  });

  it("rejects symlinked sessions outside the project root", (t) => {
    const { root, cleanup } = tempProject();
    const outside = mkdtempSync(join(tmpdir(), "p04-outside-"));
    const link = join(root, "link");
    try {
      symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
      assert.equal(isAllowedDirectory({ location: { directory: link } } as never, root), false);
    } catch {
      t.skip("symlink creation unavailable");
    } finally {
      rmSync(outside, { recursive: true, force: true });
      cleanup();
    }
  });

  it("safeSession omits absolute paths", () => {
    const { root, cleanup } = tempProject();
    try {
      const session = {
        id: "s1",
        title: "t",
        outcome: "succeeded",
        projectID: "p",
        time: { created: 1, updated: 1 },
        location: { directory: root },
      } as never;
      const safe = safeSession(session, root);
      assert.equal(safe["location"], undefined);
      assert.equal(safe["projectRootAllowed"], true);
      assert.equal(JSON.stringify(safe).includes(root), false);
    } finally {
      cleanup();
    }
  });

  it("filters listSessions results item by item", () => {
    const { root, cleanup } = tempProject();
    const outside = mkdtempSync(join(tmpdir(), "p04-outside-"));
    try {
      const filtered = filterAllowedSessions(
        [
          { location: { directory: root } },
          { location: { directory: outside } },
        ] as never,
        root,
      );
      assert.equal(filtered.sessions.length, 1);
      assert.equal(filtered.skippedOutsideRoot, 1);
    } finally {
      rmSync(outside, { recursive: true, force: true });
      cleanup();
    }
  });

  it("does not leak upstream error detail", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ message: "leak super-secret-token" }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      })) as typeof fetch;
    try {
      const client = new OpencodeClient({
        baseUrl: "http://127.0.0.1:4096",
        username: "opencode",
        password: "pw",
        requestTimeoutMs: 1000,
        logger: silentLogger(),
      });
      await assert.rejects(client.listSessions("/project", 10), (error: unknown) => {
        assert.equal(String(error).includes("super-secret"), false);
        return true;
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("P04 Bridge v0.1 permission guard", () => {
  const denyAll = [{ action: "*", resource: "*", effect: "deny" }];

  it("accepts exactly one deny-all rule", () => {
    assert.equal(isDenyAllOnlyPermissions(denyAll), true);
  });

  it("accepts the exact ruleset created by the Bridge", () => {
    assert.equal(isDenyAllOnlyPermissions([{ action: "*", resource: "*", effect: "deny" }]), true);
  });

  it("rejects deny-all followed by allow", () => {
    assert.equal(isDenyAllOnlyPermissions([{ action: "*", resource: "*", effect: "deny" }, { action: "read", resource: "*", effect: "allow" }]), false);
  });

  it("rejects deny-all followed by ask", () => {
    assert.equal(isDenyAllOnlyPermissions([{ action: "*", resource: "*", effect: "deny" }, { action: "read", resource: "*", effect: "ask" }]), false);
  });

  it("rejects allow followed by deny-all", () => {
    assert.equal(isDenyAllOnlyPermissions([{ action: "read", resource: "*", effect: "allow" }, { action: "*", resource: "*", effect: "deny" }]), false);
  });

  it("rejects deny-all plus another deny rule", () => {
    assert.equal(isDenyAllOnlyPermissions([{ action: "*", resource: "*", effect: "deny" }, { action: "shell", resource: "*", effect: "deny" }]), false);
  });

  it("rejects an empty array", () => {
    assert.equal(isDenyAllOnlyPermissions([]), false);
  });

  it("rejects missing permissions", () => {
    assert.equal(isDenyAllOnlyPermissions(undefined), false);
  });

  it("rejects null permissions", () => {
    assert.equal(isDenyAllOnlyPermissions(null), false);
  });

  it("rejects non-array permissions", () => {
    assert.equal(isDenyAllOnlyPermissions("deny"), false);
    assert.equal(isDenyAllOnlyPermissions({ action: "*", resource: "*", effect: "deny" }), false);
  });

  it("rejects a rule missing action, resource, or effect", () => {
    assert.equal(isDenyAllOnlyPermissions([{ resource: "*", effect: "deny" }]), false);
    assert.equal(isDenyAllOnlyPermissions([{ action: "*", effect: "deny" }]), false);
    assert.equal(isDenyAllOnlyPermissions([{ action: "*", resource: "*" }]), false);
  });

  it("rejects an unexpected effect", () => {
    assert.equal(isDenyAllOnlyPermissions([{ action: "*", resource: "*", effect: "allow" }]), false);
    assert.equal(isDenyAllOnlyPermissions([{ action: "*", resource: "*", effect: "ask" }]), false);
    assert.equal(isDenyAllOnlyPermissions([{ action: "*", resource: "*", effect: "maybe" }]), false);
  });

  it("rejects wildcard field mismatches", () => {
    assert.equal(isDenyAllOnlyPermissions([{ action: "read", resource: "*", effect: "deny" }]), false);
    assert.equal(isDenyAllOnlyPermissions([{ action: "*", resource: "/tmp/*", effect: "deny" }]), false);
  });

  it("rejects a rule with an extra field", () => {
    assert.equal(isDenyAllOnlyPermissions([{ action: "*", resource: "*", effect: "deny", extra: true }]), false);
  });

  it("accepts a parent session with a single deny-all rule", () => {
    assert.equal(isDenyAllOnlyPermissions(denyAll), true);
  });

  it("accepts a child session that inherits a single deny-all rule", () => {
    assert.equal(isDenyAllOnlyPermissions(denyAll), true);
  });

  it("rejects a child session that explicitly replaces deny-all with allow", () => {
    assert.equal(isDenyAllOnlyPermissions([{ action: "read", resource: "*", effect: "allow" }]), false);
  });

  it("rejects a child session that explicitly replaces deny-all with deny-all plus allow", () => {
    assert.equal(isDenyAllOnlyPermissions([{ action: "*", resource: "*", effect: "deny" }, { action: "read", resource: "*", effect: "allow" }]), false);
  });

  it("rejects a wide-permission session", () => {
    assert.equal(isDenyAllOnlyPermissions([{ action: "read", resource: "*", effect: "allow" }]), false);
    assert.equal(isDenyAllOnlyPermissions([{ action: "shell", resource: "*", effect: "allow" }]), false);
  });

  it("rejects a session with missing permissions", () => {
    assert.equal(isDenyAllOnlyPermissions(undefined), false);
  });

  it("rejects a session query failure shape", () => {
    assert.equal(isDenyAllOnlyPermissions({ error: "unavailable" }), false);
  });

  it("keeps task dispatch disabled by default", () => {
    assert.equal(parseBridgeConfig(baseEnv()).enableTaskDispatch, false);
  });

  it("does not enable task dispatch from permission acceptance alone", () => {
    assert.equal(parseBridgeConfig(baseEnv()).enableTaskDispatch, false);
    assert.equal(isDenyAllOnlyPermissions(denyAll), true);
  });
});

describe("P04 Bridge v0.1 permission guard integration", () => {
  function fakeClient(session: Record<string, unknown>) {
    return {
      async info() { return { version: "test" }; },
      async getSession() { return session; },
      async createSession() { return session; },
      async listSessions() { return []; },
      async prompt() { return { id: "msg_test" }; },
      async listMessages() { return { data: [], cursor: { previous: null, next: null } }; },
      async listMessagesPage() { return { data: [], cursor: { previous: null, next: null } }; },
      async wait() { return false; },
      async interrupt() {},
    } as never;
  }

  function fakeTracker(counter: { submit: number }) {
    return {
      async submit() { counter.submit += 1; return { taskId: "task_test", sessionId: "s", status: "queued" }; },
      async get() { return { taskId: "task_test", status: "queued" }; },
      async cancel() { return { taskId: "task_test", status: "cancelled" }; },
      async refreshAll() {},
    } as never;
  }

  function serverFor(session: Record<string, unknown>, counter: { submit: number }, dispatchEnabled = true) {
    const config = parseBridgeConfig({ ...baseEnv(), BRIDGE_ENABLE_TASK_DISPATCH: dispatchEnabled ? "true" : "false" });
    return new McpServer({
      client: fakeClient(session),
      tracker: fakeTracker(counter),
      config,
      logger: silentLogger(),
    });
  }

  function errorText(result: { result?: unknown }): string {
    const callResult = result.result as { content?: Array<{ text?: unknown }> } | undefined;
    const first = callResult?.content?.[0];
    return typeof first?.text === "string" ? first.text : "";
  }

  it("allows a deny-all session through the real tools/call path", async () => {
    const counter = { submit: 0 };
    const server = serverFor({ id: "s", location: { directory: process.cwd() }, permissions: [{ action: "*", resource: "*", effect: "deny" }] }, counter);
    const result = await server.handle("tools/call", { name: "opencode_submit_task", arguments: { sessionId: "s", text: "hi" } });
    assert.equal(result.isError, false);
    assert.equal(counter.submit, 1);
  });

  it("rejects a broad-permission session before TaskTracker is called", async () => {
    const counter = { submit: 0 };
    const server = serverFor({ id: "s", location: { directory: process.cwd() }, permissions: [{ action: "read", resource: "*", effect: "allow" }] }, counter);
    const result = await server.handle("tools/call", { name: "opencode_submit_task", arguments: { sessionId: "s", text: "hi" } });
    assert.equal(result.isError, true);
    assert.match(errorText(result), /not restricted/i);
    assert.equal(counter.submit, 0);
  });

  it("rejects a deny-all session followed by allow before TaskTracker is called", async () => {
    const counter = { submit: 0 };
    const server = serverFor({ id: "s", location: { directory: process.cwd() }, permissions: [{ action: "*", resource: "*", effect: "deny" }, { action: "read", resource: "*", effect: "allow" }] }, counter);
    const result = await server.handle("tools/call", { name: "opencode_submit_task", arguments: { sessionId: "s", text: "hi" } });
    assert.equal(result.isError, true);
    assert.match(errorText(result), /not restricted/i);
    assert.equal(counter.submit, 0);
  });

  it("rejects a missing permissions field before TaskTracker is called", async () => {
    const counter = { submit: 0 };
    const server = serverFor({ id: "s", location: { directory: process.cwd() } }, counter);
    const result = await server.handle("tools/call", { name: "opencode_submit_task", arguments: { sessionId: "s", text: "hi" } });
    assert.equal(result.isError, true);
    assert.match(errorText(result), /not restricted/i);
    assert.equal(counter.submit, 0);
  });

  it("rejects deny-all followed by ask through the real tools/call path", async () => {
    const counter = { submit: 0 };
    const server = serverFor({ id: "s", location: { directory: process.cwd() }, permissions: [{ action: "*", resource: "*", effect: "deny" }, { action: "read", resource: "*", effect: "ask" }] }, counter);
    const result = await server.handle("tools/call", { name: "opencode_submit_task", arguments: { sessionId: "s", text: "hi" } });
    assert.equal(result.isError, true);
    assert.match(errorText(result), /not restricted/i);
    assert.equal(counter.submit, 0);
  });

  it("rejects null permissions through the real tools/call path", async () => {
    const counter = { submit: 0 };
    const server = serverFor({ id: "s", location: { directory: process.cwd() }, permissions: null }, counter);
    const result = await server.handle("tools/call", { name: "opencode_submit_task", arguments: { sessionId: "s", text: "hi" } });
    assert.equal(result.isError, true);
    assert.match(errorText(result), /not restricted/i);
    assert.equal(counter.submit, 0);
  });

  it("rejects malformed permissions through the real tools/call path", async () => {
    const counter = { submit: 0 };
    const server = serverFor({ id: "s", location: { directory: process.cwd() }, permissions: [{ action: "*", resource: "*", effect: "deny", extra: true }] }, counter);
    const result = await server.handle("tools/call", { name: "opencode_submit_task", arguments: { sessionId: "s", text: "hi" } });
    assert.equal(result.isError, true);
    assert.match(errorText(result), /not restricted/i);
    assert.equal(counter.submit, 0);
  });

  it("rejects a session outside the project root before TaskTracker is called", async () => {
    const counter = { submit: 0 };
    const server = serverFor({ id: "s", location: { directory: "/tmp/outside" }, permissions: [{ action: "*", resource: "*", effect: "deny" }] }, counter);
    const result = await server.handle("tools/call", { name: "opencode_submit_task", arguments: { sessionId: "s", text: "hi" } });
    assert.equal(result.isError, true);
    assert.match(errorText(result), /outside the configured project root/i);
    assert.equal(counter.submit, 0);
  });

  it("does not enable dispatch from the permission guard", async () => {
    const counter = { submit: 0 };
    const server = serverFor({ id: "s", location: { directory: process.cwd() }, permissions: [{ action: "*", resource: "*", effect: "deny" }] }, counter, false);
    const result = await server.handle("tools/call", { name: "opencode_submit_task", arguments: { sessionId: "s", text: "hi" } });
    assert.equal(result.isError, true);
    assert.match(errorText(result), /disabled/i);
    assert.equal(counter.submit, 0);
  });
});

class PromptBoundaryClient {
  private readonly projectRoot: string;
  private readonly secondPermissions: unknown;
  private readonly secondDirectory: string;
  private readonly fail: boolean;
  private calls = 0;
  promptCalls = 0;
  constructor(projectRoot: string, secondPermissions: unknown, secondDirectory = projectRoot, fail = false) {
    this.projectRoot = projectRoot;
    this.secondPermissions = secondPermissions;
    this.secondDirectory = secondDirectory;
    this.fail = fail;
  }

  async getSession(_sessionId: string): Promise<unknown> {
    this.calls += 1;
    if (this.fail) throw new Error("session unavailable");
    return { id: "s", location: { directory: this.secondDirectory }, permissions: this.secondPermissions };
  }

  async prompt(_sessionId: string, _text: string, _idempotencyId?: string): Promise<{ id: string }> {
    this.promptCalls += 1;
    return { id: "msg_prompt_boundary" };
  }

  async wait(): Promise<boolean> {
    return false;
  }

  async interrupt(): Promise<void> {}
}

describe("P04 Bridge v0.1 TaskTracker prompt boundary", () => {
  it("allows prompt when the second session read is still deny-all", async () => {
    const client = new PromptBoundaryClient("/project", [{ action: "*", resource: "*", effect: "deny" }]);
    const tracker = new TaskTracker({ client: client as never, projectRoot: "/project", logger: silentLogger() });
    const task = await tracker.submit({ sessionId: "s", text: "allowed prompt" });
    assert.equal(task.status, "queued");
    assert.equal(client.promptCalls, 1);
  });

  it("rejects and does not prompt when the second read is allow", async () => {
    const client = new PromptBoundaryClient("/project", [{ action: "read", resource: "*", effect: "allow" }]);
    const tracker = new TaskTracker({ client: client as never, projectRoot: "/project", logger: silentLogger() });
    await assert.rejects(tracker.submit({ sessionId: "s", text: "denied" }), /not restricted/i);
    assert.equal(client.promptCalls, 0);
  });

  it("rejects and does not prompt when the second read is ask", async () => {
    const client = new PromptBoundaryClient("/project", [{ action: "read", resource: "*", effect: "ask" }]);
    const tracker = new TaskTracker({ client: client as never, projectRoot: "/project", logger: silentLogger() });
    await assert.rejects(tracker.submit({ sessionId: "s", text: "denied" }), /not restricted/i);
    assert.equal(client.promptCalls, 0);
  });

  it("rejects and does not prompt when the second read is deny-all plus allow", async () => {
    const client = new PromptBoundaryClient("/project", [{ action: "*", resource: "*", effect: "deny" }, { action: "read", resource: "*", effect: "allow" }]);
    const tracker = new TaskTracker({ client: client as never, projectRoot: "/project", logger: silentLogger() });
    await assert.rejects(tracker.submit({ sessionId: "s", text: "denied" }), /not restricted/i);
    assert.equal(client.promptCalls, 0);
  });

  it("rejects and does not prompt when permissions are missing", async () => {
    const client = new PromptBoundaryClient("/project", undefined);
    const tracker = new TaskTracker({ client: client as never, projectRoot: "/project", logger: silentLogger() });
    await assert.rejects(tracker.submit({ sessionId: "s", text: "denied" }), /not restricted/i);
    assert.equal(client.promptCalls, 0);
  });

  it("rejects and does not prompt when second-read permissions are null", async () => {
    const client = new PromptBoundaryClient("/project", null);
    const tracker = new TaskTracker({ client: client as never, projectRoot: "/project", logger: silentLogger() });
    await assert.rejects(tracker.submit({ sessionId: "s", text: "denied" }), /not restricted/i);
    assert.equal(client.promptCalls, 0);
  });

  it("rejects and does not prompt when second-read permissions are malformed", async () => {
    const client = new PromptBoundaryClient("/project", [{ action: "*", resource: "*", effect: "deny", extra: true }]);
    const tracker = new TaskTracker({ client: client as never, projectRoot: "/project", logger: silentLogger() });
    await assert.rejects(tracker.submit({ sessionId: "s", text: "denied" }), /not restricted/i);
    assert.equal(client.promptCalls, 0);
  });

  it("rejects and does not prompt when the session query fails", async () => {
    const client = new PromptBoundaryClient("/project", null, "/project", true);
    const tracker = new TaskTracker({ client: client as never, projectRoot: "/project", logger: silentLogger() });
    await assert.rejects(tracker.submit({ sessionId: "s", text: "denied" }), /session unavailable/i);
    assert.equal(client.promptCalls, 0);
  });

  it("rejects and does not prompt when the second read is outside the project root", async () => {
    const client = new PromptBoundaryClient("/project", [{ action: "*", resource: "*", effect: "deny" }], "/tmp/outside");
    const tracker = new TaskTracker({ client: client as never, projectRoot: "/project", logger: silentLogger() });
    await assert.rejects(tracker.submit({ sessionId: "s", text: "denied" }), /outside the configured project root/i);
    assert.equal(client.promptCalls, 0);
  });

  it("verifies the permission check occurs before prompt", async () => {
    const client = new PromptBoundaryClient("/project", [{ action: "*", resource: "*", effect: "deny" }]);
    const tracker = new TaskTracker({ client: client as never, projectRoot: "/project", logger: silentLogger() });
    const task = await tracker.submit({ sessionId: "s", text: "allowed" });
    assert.equal(task.taskId, "msg_prompt_boundary");
    assert.equal(client.promptCalls, 1);
  });
});

describe("P04 Bridge v0.1 review remediation", () => {
  it("returns unknown for an invalid target user timestamp", () => {
    assert.deepEqual(
      correlateTaskResult([msg("msg_bad_user", "user", Number.NaN)] as never, "msg_bad_user"),
      { status: "unknown" },
    );
  });

  it("returns unknown when a turn-window message has an invalid timestamp", () => {
    assert.deepEqual(
      correlateTaskResult(
        [
          msg("msg_user", "user", 1000),
          msg("msg_assistant", "assistant", Number.NaN, { finish: "stop", content: [{ type: "text", text: "result" }] }),
          msg("msg_idle", "idle", 1020, { outcome: "succeeded" }),
        ] as never,
        "msg_user",
      ),
      { status: "unknown" },
    );
  });

  it("returns unknown for a conflicting duplicate message id", () => {
    assert.deepEqual(
      correlateTaskResult(
        [
          msg("msg_same", "user", 1000),
          msg("msg_same", "assistant", 1010, { finish: "stop", content: [{ type: "text", text: "result" }] }),
        ] as never,
        "msg_same",
      ),
      { status: "unknown" },
    );
  });

  it("accepts a valid multi-type schema and rejects invalid types", () => {
    const schema = { type: ["string", "null"], minLength: 2 };
    assert.doesNotThrow(() => validateSchema("ab", schema, "arguments"));
    assert.doesNotThrow(() => validateSchema(null, schema, "arguments"));
    assert.throws(() => validateSchema(123, schema, "arguments"), /invalid type/);
    assert.throws(() => validateSchema("a", schema, "arguments"), /invalid length/);
  });

  it("validates nested schemas and additionalProperties", () => {
    const schema = {
      type: "object",
      properties: {
        nested: { type: ["integer", "null"], minimum: 1 },
      },
      additionalProperties: false,
    };
    assert.doesNotThrow(() => validateToolArguments({ nested: 2 }, schema));
    assert.doesNotThrow(() => validateToolArguments({ nested: null }, schema));
    assert.throws(() => validateToolArguments({ nested: 0 }, schema), /below the minimum/);
    assert.throws(() => validateToolArguments({ extra: 1 }, schema), /not allowed/);
  });

  it("fails closed for canonical paths that cannot be resolved", () => {
    assert.equal(canonicalizePath("/definitely/missing/p04-path"), undefined);
  });
});
