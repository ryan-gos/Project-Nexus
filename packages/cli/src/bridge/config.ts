import { statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { ConfigError, type LogLevel } from "@nexus/contracts";

export const BRIDGE_TOOL_NAMES = [
  "bridge_health",
  "opencode_list_sessions",
  "opencode_get_session",
  "opencode_create_session",
  "opencode_submit_task",
  "opencode_get_messages",
  "opencode_get_task_status",
  "opencode_cancel_task",
] as const;

export type BridgeToolName = (typeof BRIDGE_TOOL_NAMES)[number];

export interface BridgeConfig {
  readonly host: string;
  readonly port: number;
  readonly token: string;
  readonly opencodeBaseUrl: string;
  readonly opencodeUsername: string;
  readonly opencodePassword: string;
  readonly projectRoot: string;
  readonly pollIntervalMs: number;
  readonly requestTimeoutMs: number;
  readonly toolAllowlist: readonly BridgeToolName[];
  readonly enableTaskDispatch: boolean;
  readonly logLevel: LogLevel;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);
const LOG_LEVELS = new Set(["fatal", "error", "warn", "info", "debug", "trace", "none"]);

function required(env: Record<string, string | undefined>, key: string): string {
  const value = env[key];
  if (value === undefined || value.length === 0) {
    throw new ConfigError("Missing required environment variable " + key);
  }
  return value;
}

function optional(env: Record<string, string | undefined>, key: string, fallback: string): string {
  const value = env[key];
  return value === undefined || value.length === 0 ? fallback : value;
}

function integer(env: Record<string, string | undefined>, key: string, fallback: number, min: number, max: number): number {
  const raw = env[key];
  if (raw === undefined || raw.length === 0) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new ConfigError(key + " must be an integer between " + min + " and " + max);
  }
  return value;
}

function loopbackHostname(hostname: string): boolean {
  const normalized = hostname.replace(/^[|]$/g, "");
  return LOOPBACK_HOSTS.has(normalized);
}

export function parseBridgeConfig(env: Record<string, string | undefined>): BridgeConfig {
  const token = required(env, "BRIDGE_TOKEN");
  if (token.length < 32) {
    throw new ConfigError("BRIDGE_TOKEN must be at least 32 characters");
  }

  const host = optional(env, "BRIDGE_HOST", "127.0.0.1");
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new ConfigError("BRIDGE_HOST must be a loopback address (127.0.0.1, ::1, or localhost)");
  }

  const port = integer(env, "BRIDGE_PORT", 8787, 1, 65535);
  const opencodeBaseUrl = optional(env, "OPENCODE_BASE_URL", "http://127.0.0.1:4096");
  let url: URL;
  try {
    url = new URL(opencodeBaseUrl);
  } catch {
    throw new ConfigError("OPENCODE_BASE_URL is not a valid URL");
  }
  if (url.protocol !== "http:") {
    throw new ConfigError("OPENCODE_BASE_URL must use http:// for a loopback OpenCode server");
  }
  if (!loopbackHostname(url.hostname)) {
    throw new ConfigError("OPENCODE_BASE_URL must point to a loopback OpenCode server");
  }
  if (url.pathname !== "/") {
    throw new ConfigError("OPENCODE_BASE_URL must not include a path");
  }

  const projectRoot = resolve(required(env, "BRIDGE_PROJECT_ROOT"));
  if (!isAbsolute(projectRoot) || !statSync(projectRoot).isDirectory()) {
    throw new ConfigError("BRIDGE_PROJECT_ROOT must be an existing absolute directory");
  }

  const allowlistRaw = optional(env, "BRIDGE_TOOL_ALLOWLIST", BRIDGE_TOOL_NAMES.join(","));
  const toolAllowlist = allowlistRaw
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  if (toolAllowlist.length === 0) {
    throw new ConfigError("BRIDGE_TOOL_ALLOWLIST must not be empty");
  }
  const unknown = toolAllowlist.filter((name) => !(BRIDGE_TOOL_NAMES as readonly string[]).includes(name));
  if (unknown.length > 0) {
    throw new ConfigError("Unknown tool(s) in BRIDGE_TOOL_ALLOWLIST: " + unknown.join(", "));
  }

  const enableTaskDispatch = optional(env, "BRIDGE_ENABLE_TASK_DISPATCH", "false") === "true";
  const logLevel = optional(env, "BRIDGE_LOG_LEVEL", "info") as LogLevel;
  if (!LOG_LEVELS.has(logLevel)) {
    throw new ConfigError("BRIDGE_LOG_LEVEL is invalid");
  }

  return {
    host,
    port,
    token,
    opencodeBaseUrl: url.origin,
    opencodeUsername: optional(env, "OPENCODE_USERNAME", "opencode"),
    opencodePassword: required(env, "OPENCODE_PASSWORD"),
    projectRoot,
    pollIntervalMs: integer(env, "BRIDGE_POLL_INTERVAL_MS", 1000, 100, 60_000),
    requestTimeoutMs: integer(env, "BRIDGE_REQUEST_TIMEOUT_MS", 30_000, 1_000, 300_000),
    toolAllowlist: toolAllowlist as readonly BridgeToolName[],
    enableTaskDispatch,
    logLevel,
  };
}
