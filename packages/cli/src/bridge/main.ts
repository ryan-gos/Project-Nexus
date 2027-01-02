#!/usr/bin/env node
import { parseBridgeConfig } from "./config.js";
import { startBridge } from "./server.js";
import { createLogger } from "@nexus/infrastructure";

const VERSION = "0.1.0";

function usage(): string {
  return [
    "nexus-bridge - ChatGPT MCP bridge to a local OpenCode server",
    "",
    "Environment:",
    "  BRIDGE_TOKEN                 required; at least 32 characters",
    "  BRIDGE_PROJECT_ROOT          required; existing project directory",
    "  OPENCODE_PASSWORD            required; local OpenCode server password",
    "  OPENCODE_BASE_URL            default http://127.0.0.1:4096 (loopback only)",
    "  OPENCODE_USERNAME            default opencode",
    "  BRIDGE_HOST                  default 127.0.0.1 (loopback only)",
    "  BRIDGE_PORT                  default 8787",
    "  BRIDGE_TOOL_ALLOWLIST        comma-separated subset; default all tools",
    "  BRIDGE_ENABLE_TASK_DISPATCH   true to enable task dispatch; default false",
    "  BRIDGE_POLL_INTERVAL_MS      default 1000",
    "  BRIDGE_REQUEST_TIMEOUT_MS    default 30000",
    "  BRIDGE_LOG_LEVEL             default info",
    "",
    "Flags:",
    "  --check        validate configuration and exit",
    "  --version      print version",
    "  --help         print this help",
  ].join("\n");
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(usage() + "\n");
    return;
  }
  if (args.includes("--version")) {
    process.stdout.write(VERSION + "\n");
    return;
  }
  let config;
  try {
    config = parseBridgeConfig(process.env);
  } catch (error) {
    const logger = createLogger({ level: "error", module: "nexus.bridge" });
    logger.error("bridge.config.invalid", { message: error instanceof Error ? error.message : String(error) });
    process.exitCode = 2;
    return;
  }
  if (args.includes("--check")) {
    const logger = createLogger({ level: config.logLevel, module: "nexus.bridge" });
    logger.info("bridge.config.valid", { host: config.host, port: config.port, projectRoot: config.projectRoot, tools: config.toolAllowlist.length });
    return;
  }

  const logger = createLogger({ level: config.logLevel, module: "nexus.bridge" });
  const handle = await startBridge({ config, logger });
  const shutdown = async (): Promise<void> => {
    await handle.close();
    logger.info("bridge.stopped");
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
}

void main().catch((error) => {
  const logger = createLogger({ level: "error", module: "nexus.bridge" });
  logger.error("bridge.failed", { message: error instanceof Error ? error.message : String(error) });
  process.exitCode = 1;
});
