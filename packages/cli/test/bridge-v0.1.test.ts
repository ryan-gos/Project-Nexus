import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type LogRecord } from "@nexus/contracts";
import { createLogger } from "@nexus/infrastructure";
import { parseBridgeConfig } from "../dist/bridge/config.js";
import { OpencodeError, OpencodeClient } from "../dist/bridge/opencode.js";
import { TaskTracker, correlateTaskResult } from "../dist/bridge/tasks.js";
import { startBridge } from "../dist/bridge/server.js";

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
      BRIDGE_TOOL_ALLOWLIST: "bridge_health",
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

      const deniedTool = await wire(port, JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "opencode_submit_task", arguments: {} } }));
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
