import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type LogRecord } from "@nexus/contracts";
import { createLogger } from "@nexus/infrastructure";
import { parseBridgeConfig } from "../dist/bridge/config.js";
import { OpencodeClient } from "../dist/bridge/opencode.js";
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

async function rpc(port: number, token: string, body: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const response = await fetch("http://127.0.0.1:" + port + "/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + token,
    },
    body: JSON.stringify(body),
  });
  return { status: response.status, json: (await response.json()) as Record<string, unknown> };
}

describe("P04 Bridge v0.1 config and security", () => {
  it("rejects missing token, short token, non-loopback host and non-loopback upstream", () => {
    assert.throws(() => parseBridgeConfig({ ...baseEnv(), BRIDGE_TOKEN: "" }), /BRIDGE_TOKEN/);
    assert.throws(() => parseBridgeConfig({ ...baseEnv(), BRIDGE_TOKEN: "short" }), /at least 32/);
    assert.throws(() => parseBridgeConfig({ ...baseEnv(), BRIDGE_HOST: "0.0.0.0" }), /loopback/);
    assert.throws(() => parseBridgeConfig({ ...baseEnv(), OPENCODE_BASE_URL: "http://example.com:4096" }), /loopback/);
    assert.throws(() => parseBridgeConfig({ ...baseEnv(), OPENCODE_BASE_URL: "https://127.0.0.1:4096" }), /http/);
  });

  it("enforces tool allowlist and project root", () => {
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

  it("rejects unauthorized requests and exposes only allowlisted tools", async () => {
    const port = await freePort();
    const env = baseEnv();
    const config = parseBridgeConfig({
      ...env,
      BRIDGE_PORT: String(port),
      BRIDGE_TOOL_ALLOWLIST: "bridge_health",
    });
    const handle = await startBridge({ config, logger: silentLogger() });
    try {
      const unauthorized = await fetch("http://127.0.0.1:" + port + "/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer wrong" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
      assert.equal(unauthorized.status, 401);

      const init = await rpc(port, env.BRIDGE_TOKEN, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
      assert.equal(init.status, 200);
      const initResult = init.json["result"] as Record<string, unknown>;
      assert.equal((initResult["serverInfo"] as Record<string, unknown>)["name"], "nexus-opencode-bridge");

      const list = await rpc(port, env.BRIDGE_TOKEN, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
      const tools = ((list.json["result"] as Record<string, unknown>)["tools"] as Array<{ name: string }>).map(
        (tool) => tool.name,
      );
      assert.deepEqual(tools, ["bridge_health"]);

      const denied = await rpc(port, env.BRIDGE_TOKEN, {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "opencode_create_session", arguments: {} },
      });
      assert.ok((denied.json["error"] as Record<string, unknown>) !== undefined);

      const health = await fetch("http://127.0.0.1:" + port + "/healthz");
      assert.equal(health.status, 200);
    } finally {
      await handle.close();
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
