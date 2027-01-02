import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { ValidationError, type Logger } from "@nexus/contracts";
import type { BridgeConfig } from "./config.js";
import { McpServer } from "./mcp.js";
import { OpencodeClient } from "./opencode.js";
import { TaskTracker } from "./tasks.js";

export interface BridgeServerOptions {
  readonly config: BridgeConfig;
  readonly logger: Logger;
}

export interface BridgeServerHandle {
  readonly server: Server;
  readonly port: number;
  close(): Promise<void>;
}

const MAX_BODY_BYTES = 1_000_000;
const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2025-03-26", "2024-11-05"]);

function sendJson(response: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  response.end(body);
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > MAX_BODY_BYTES) throw new ValidationError("Request body too large", { details: { limitBytes: MAX_BODY_BYTES } });
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function authorize(request: IncomingMessage, config: BridgeConfig): boolean {
  const header = request.headers.authorization;
  if (header === undefined || !header.startsWith("Bearer ")) return false;
  const provided = header.slice("Bearer ".length).trim();
  const expected = config.token;
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(provided), Buffer.from(expected));
}

function acceptsJsonOrEventStream(request: IncomingMessage): boolean {
  const accept = request.headers.accept;
  if (accept === undefined || accept.trim().length === 0) return true;
  return accept.includes("*/*") || accept.includes("application/json") || accept.includes("text/event-stream");
}

function jsonRpcError(id: unknown, code: number, message: string): Record<string, unknown> {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

export async function startBridge(options: BridgeServerOptions): Promise<BridgeServerHandle> {
  const { config, logger } = options;
  const client = new OpencodeClient({
    baseUrl: config.opencodeBaseUrl,
    username: config.opencodeUsername,
    password: config.opencodePassword,
    requestTimeoutMs: config.requestTimeoutMs,
    logger,
  });
  const tracker = new TaskTracker({
    client,
    projectRoot: config.projectRoot,
    logger,
    maxActiveTasks: config.maxActiveTasks,
    maxActiveTasksPerSession: config.maxActiveTasksPerSession,
    maxTaskAgeMs: config.maxTaskAgeMs,
    maxRefreshConcurrency: config.maxRefreshConcurrency,
    idempotencyTtlMs: config.idempotencyTtlMs,
    pollFailureBaseMs: config.pollFailureBaseMs,
    pollFailureMaxMs: config.pollFailureMaxMs,
    cancelTimeoutMs: config.cancelTimeoutMs,
    messagePageSize: config.messagePageSize,
  });
  const mcp = new McpServer({ client, tracker, config, logger });

  const server = createServer(async (request, response) => {
    const started = Date.now();
    try {
      const method = request.method ?? "GET";
      const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;

      if (path === "/healthz" && method === "GET") {
        sendJson(response, 200, { status: "ok", service: "nexus-opencode-bridge", version: "0.1.0" });
        return;
      }

      if (path !== "/mcp") {
        sendJson(response, 404, { code: "NOT_FOUND", message: "Not found" });
        return;
      }

      if (method === "OPTIONS") {
        response.writeHead(204, {
          "Access-Control-Allow-Methods": "POST, GET, DELETE, OPTIONS",
          "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept, Mcp-Session-Id, Last-Event-ID",
          "Access-Control-Expose-Headers": "Mcp-Session-Id",
          "Access-Control-Max-Age": "600",
        });
        response.end();
        return;
      }

      if (!authorize(request, config)) {
        response.writeHead(401, { "WWW-Authenticate": "Bearer", "Content-Type": "application/json; charset=utf-8" });
        response.end(JSON.stringify({ code: "UNAUTHORIZED", message: "Bridge authentication required" }));
        return;
      }

      if (!acceptsJsonOrEventStream(request)) {
        sendJson(response, 406, { code: "NOT_ACCEPTABLE", message: "Accept must include application/json or text/event-stream" });
        return;
      }

      if (method === "POST") {
        const contentType = request.headers["content-type"] ?? "";
        if (!contentType.includes("application/json")) {
          sendJson(response, 415, { code: "UNSUPPORTED_MEDIA_TYPE", message: "Content-Type must be application/json" });
          return;
        }
        const raw = await readBody(request);
        let message: unknown;
        try {
          message = JSON.parse(raw);
        } catch {
          sendJson(response, 400, { code: "INVALID_JSON", message: "Malformed JSON-RPC body" });
          return;
        }
        if (message === null || typeof message !== "object" || Array.isArray(message)) {
          sendJson(response, 400, jsonRpcError(null, -32600, "JSON-RPC request must be an object"));
          return;
        }
        const record = message as Record<string, unknown>;
        if (record["jsonrpc"] !== "2.0") {
          sendJson(response, 400, jsonRpcError(record["id"] ?? null, -32600, "Invalid JSON-RPC version; expected 2.0"));
          return;
        }
        const id = record["id"];
        const rpcMethod = record["method"];
        if (typeof rpcMethod !== "string" || rpcMethod.length === 0) {
          sendJson(response, 400, jsonRpcError(id ?? null, -32600, "JSON-RPC method is required"));
          return;
        }
        if (id !== undefined && id !== null && typeof id !== "string" && typeof id !== "number") {
          sendJson(response, 400, jsonRpcError(null, -32600, "JSON-RPC id must be string, number, or null"));
          return;
        }
        const isNotification = id === undefined;
        if (rpcMethod === "initialize") {
          const params = record["params"];
          const requested = params !== null && typeof params === "object"
            ? (params as Record<string, unknown>)["protocolVersion"]
            : undefined;
          if (requested !== undefined && (typeof requested !== "string" || !SUPPORTED_PROTOCOL_VERSIONS.has(requested))) {
            sendJson(response, 200, jsonRpcError(id ?? null, -32602, "Unsupported MCP protocol version"));
            return;
          }
        }
        if (isNotification) {
          // Streamable HTTP: notifications receive 202 Accepted with an empty body.
          response.writeHead(202);
          response.end();
          return;
        }
        const params = record["params"] ?? null;
        try {
          const handled = await mcp.handle(rpcMethod, params);
          sendJson(response, 200, { jsonrpc: "2.0", id, result: handled.result });
        } catch (error) {
          const message = error instanceof Error ? error.message : "Invalid request";
          const code = message.startsWith("Method not found:") ? -32601 : -32600;
          sendJson(response, 200, jsonRpcError(id, code, message));
        }
        return;
      }

      if (method === "GET") {
        response.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
        });
        response.write(": connected\n\n");
        const heartbeat = setInterval(() => response.write(": ping\n\n"), 15_000);
        request.on("close", () => clearInterval(heartbeat));
        return;
      }

      if (method === "DELETE") {
        response.writeHead(204);
        response.end();
        return;
      }

      sendJson(response, 405, { code: "METHOD_NOT_ALLOWED", message: "Method not allowed" });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Internal bridge error";
      logger.error("bridge.request.failed", { method: request.method, path: request.url, message });
      if (!response.headersSent) {
        const status = error instanceof ValidationError ? 400 : 500;
        sendJson(response, status, { code: status === 400 ? "INVALID_REQUEST" : "INTERNAL_ERROR", message });
      } else response.end();
    } finally {
      logger.info("bridge.http", { method: request.method, path: request.url, durationMs: Date.now() - started });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const poller = setInterval(() => void tracker.refreshAll(), config.pollIntervalMs);
  poller.unref();

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    clearInterval(poller);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };

  logger.info("bridge.started", { host: config.host, port: config.port, projectRoot: config.projectRoot, tools: config.toolAllowlist.length });
  return { server, port: config.port, close };
}
