import {
  ConflictError,
  NotFoundError,
  ValidationError,
  type Logger,
} from "@nexus/contracts";
import { BRIDGE_TOOL_NAMES, type BridgeConfig } from "./config.js";
import { extractAssistantText, filterAllowedSessions, isAllowedDirectory, isDenyAllOnlyPermissions, safeSession, type OpencodeClient, type OpencodeMessage } from "./opencode.js";
import type { TaskRecord, TaskTracker } from "./tasks.js";

export interface McpServerOptions {
  readonly client: import("./opencode.js").OpencodeClient;
  readonly tracker: TaskTracker;
  readonly config: BridgeConfig;
  readonly logger: Logger;
}

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const TOOL_DEFINITIONS: readonly ToolDefinition[] = [
  {
    name: "bridge_health",
    description: "Return Bridge and OpenCode reachability and capability information.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "opencode_list_sessions",
    description: "List sessions in the configured project directory.",
    inputSchema: {
      type: "object",
      properties: { limit: { type: "integer", minimum: 1, maximum: 100, default: 50 } },
      additionalProperties: false,
    },
  },
  {
    name: "opencode_get_session",
    description: "Inspect a session in the configured project directory.",
    inputSchema: {
      type: "object",
      properties: { sessionId: { type: "string", minLength: 1 } },
      required: ["sessionId"],
      additionalProperties: false,
    },
  },
  {
    name: "opencode_create_session",
    description: "Create a session in the configured project directory.",
    inputSchema: {
      type: "object",
      properties: { title: { type: "string", maxLength: 200 } },
      additionalProperties: false,
    },
  },
  {
    name: "opencode_submit_task",
    description: "Submit an asynchronous task to a session. The task is not complete until status is terminal.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", minLength: 1 },
        text: { type: "string", minLength: 1, maxLength: 100_000 },
        idempotencyKey: { type: "string", minLength: 1, maxLength: 200 },
      },
      required: ["sessionId", "text"],
      additionalProperties: false,
    },
  },
  {
    name: "opencode_get_messages",
    description: "Read user/assistant messages and text from a session.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", minLength: 1 },
        limit: { type: "integer", minimum: 1, maximum: 200, default: 100 },
      },
      required: ["sessionId"],
      additionalProperties: false,
    },
  },
  {
    name: "opencode_get_task_status",
    description: "Get the tracked status of a submitted task. Queued or running is not completion.",
    inputSchema: {
      type: "object",
      properties: { taskId: { type: "string", minLength: 1 } },
      required: ["taskId"],
      additionalProperties: false,
    },
  },
  {
    name: "opencode_cancel_task",
    description: "Request cancellation of a tracked task. Completion must be observed.",
    inputSchema: {
      type: "object",
      properties: { taskId: { type: "string", minLength: 1 } },
      required: ["taskId"],
      additionalProperties: false,
    },
  },
];

const TOOLS = new Map(TOOL_DEFINITIONS.map((tool) => [tool.name, tool]));

interface ToolContext {
  readonly client: import("./opencode.js").OpencodeClient;
  readonly tracker: TaskTracker;
  readonly config: BridgeConfig;
  readonly logger: import("@nexus/contracts").Logger;
}

function textArg(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== "string") throw new ValidationError("Argument " + key + " must be a string");
  return value;
}

function intArg(args: Record<string, unknown>, key: string, fallback: number, min: number, max: number): number {
  const value = args[key];
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new ValidationError("Argument " + key + " must be an integer between " + min + " and " + max);
  }
  return value;
}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  return value === undefined ? undefined : typeof value === "string" ? value : undefined;
}

function matchesType(value: unknown, type: string): boolean {
  switch (type) {
    case "object":
      return value !== null && typeof value === "object" && !Array.isArray(value);
    case "array":
      return Array.isArray(value);
    case "string":
      return typeof value === "string";
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    default:
      return true;
  }
}

export function validateSchema(value: unknown, schema: Record<string, unknown>, path: string): void {
  if (schema === null || typeof schema !== "object") return;
  const type = schema["type"];
  const types = Array.isArray(type) ? type : [type];
  const declaredTypes = types.filter((candidate): candidate is string => typeof candidate === "string");
  if (declaredTypes.length > 0 && !declaredTypes.some((candidate) => matchesType(value, candidate))) {
    throw new ValidationError(path + " has an invalid type");
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    const textValue: unknown = value;
    if (typeof textValue === "string") {
      const minLength = typeof schema["minLength"] === "number" ? schema["minLength"] : 0;
      const maxLength = typeof schema["maxLength"] === "number" ? schema["maxLength"] : Number.MAX_SAFE_INTEGER;
      if (textValue.length < minLength || textValue.length > maxLength) {
        throw new ValidationError(path + " has an invalid length");
      }
    }
    const numberValue: unknown = value;
    if (typeof numberValue === "number") {
      const minimum = schema["minimum"];
      const maximum = schema["maximum"];
      if (typeof minimum === "number" && numberValue < minimum) throw new ValidationError(path + " is below the minimum");
      if (typeof maximum === "number" && numberValue > maximum) throw new ValidationError(path + " is above the maximum");
    }
    return;
  }

  const required = Array.isArray(schema["required"]) ? schema["required"] : [];
  for (const key of required) {
    if (typeof key !== "string") continue;
    if ((value as Record<string, unknown>)[key] === undefined) {
      throw new ValidationError(path + "." + key + " is required");
    }
  }

  const properties = schema["properties"];
  if (properties !== null && typeof properties === "object" && !Array.isArray(properties)) {
    const record = value as Record<string, unknown>;
    if (schema["additionalProperties"] === false) {
      for (const key of Object.keys(record)) {
        if (!Object.prototype.hasOwnProperty.call(properties, key)) {
          throw new ValidationError(path + "." + key + " is not allowed");
        }
      }
    }
    for (const [key, propertySchema] of Object.entries(properties)) {
      if (record[key] === undefined) continue;
      validateSchema(record[key], propertySchema as Record<string, unknown>, path + "." + key);
    }
  }
}

export function validateToolArguments(args: unknown, schema: Record<string, unknown>): void {
  if (args === null || typeof args !== "object" || Array.isArray(args)) {
    throw new ValidationError("Tool arguments must be an object");
  }
  validateSchema(args, schema, "arguments");
}

function safeMessage(message: OpencodeMessage): Record<string, unknown> {
  const text =
    typeof message.text === "string"
      ? message.text
      : message.content === undefined
        ? undefined
        : message.content
            .filter((part) => part["type"] === "text" && typeof part["text"] === "string")
            .map((part) => part["text"] as string)
            .join("\n");
  const toolCalls = (message.content ?? [])
    .filter((part) => part["type"] === "tool")
    .map((part) => ({
      name: part["toolName"],
      state: part["state"],
    }));
  return {
    id: message.id,
    type: message.type,
    role: message.type === "user" ? "user" : message.type === "assistant" ? "assistant" : "system",
    text,
    finish: message.finish,
    outcome: message.outcome,
    toolCalls,
    time: message.time,
  };
}

function safeTask(task: TaskRecord): Record<string, unknown> {
  return {
    taskId: task.taskId,
    sessionId: task.sessionId,
    status: task.status,
    outcome: task.outcome,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    finalText: task.finalText,
    finalTextLength: task.finalText === undefined ? undefined : task.finalText.length,
    error: task.error,
  };
}

export { isDenyAllOnlyPermissions } from "./opencode.js";

export class McpServer {
  private readonly client: ToolContext["client"];
  private readonly tracker: TaskTracker;
  private readonly config: BridgeConfig;
  private readonly logger: ToolContext["logger"];

  constructor(options: McpServerOptions) {
    this.client = options.client;
    this.tracker = options.tracker;
    this.config = options.config;
    this.logger = options.logger;
  }

  tools(): readonly ToolDefinition[] {
    return TOOL_DEFINITIONS.filter((tool) => this.config.toolAllowlist.includes(tool.name as never));
  }

  private async callTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    switch (name) {
      case "bridge_health": {
        await this.client.info();
        return {
          bridge: "ok",
          version: "0.1.0",
          mcp: "ready",
          opencode: "reachable",
          capabilities: ["sessions", "task-submit", "async-status", "messages", "cancel"],
          projectRootAllowed: true,
          taskDispatchEnabled: this.config.enableTaskDispatch,
          taskStore: "memory",
        };
      }
      case "opencode_list_sessions": {
        const limit = intArg(args, "limit", 50, 1, 100);
        const sessions = await this.client.listSessions(this.config.projectRoot, limit);
        const allowed = filterAllowedSessions(sessions, this.config.projectRoot);
        return {
          sessions: allowed.sessions.map((session) => safeSession(session, this.config.projectRoot)),
          count: allowed.sessions.length,
          skippedOutsideRoot: allowed.skippedOutsideRoot,
        };
      }
      case "opencode_get_session": {
        const sessionId = textArg(args, "sessionId");
        const session = await this.client.getSession(sessionId);
        if (!isAllowedDirectory(session, this.config.projectRoot)) {
          throw new ConflictError("Session is outside the configured project root");
        }
        return safeSession(session, this.config.projectRoot);
      }
      case "opencode_create_session": {
        const title = optionalString(args, "title");
        const session = await this.client.createSession({
          title,
          directory: this.config.projectRoot,
          permissions: [{ action: "*", resource: "*", effect: "deny" }],
        });
        return safeSession(session, this.config.projectRoot);
      }
      case "opencode_submit_task": {
        if (!this.config.enableTaskDispatch) {
          throw new ConflictError("Remote task dispatch is disabled; validate OpenCode tool permissions and enable explicitly");
        }
        const sessionId = textArg(args, "sessionId");
        const text = textArg(args, "text");
        const idempotencyKey = optionalString(args, "idempotencyKey");
        const session = await this.client.getSession(sessionId);
        if (!isAllowedDirectory(session, this.config.projectRoot)) {
          throw new ConflictError("Session is outside the configured project root");
        }
        const permissions = session.permissions;
        if (!isDenyAllOnlyPermissions(permissions)) {
          throw new ConflictError("Session permissions are not restricted; remote task dispatch is disabled");
        }
        const task = await this.tracker.submit({ sessionId, text, idempotencyKey });
        return { taskId: task.taskId, sessionId: task.sessionId, status: "queued" };
      }
      case "opencode_get_messages": {
        const sessionId = textArg(args, "sessionId");
        const limit = intArg(args, "limit", 100, 1, 200);
        const session = await this.client.getSession(sessionId);
        if (!isAllowedDirectory(session, this.config.projectRoot)) {
          throw new ConflictError("Session is outside the configured project root");
        }
        const page = await this.client.listMessages(sessionId, limit);
        return {
          sessionId,
          outcome: session.outcome,
          messages: page.data.map(safeMessage),
          finalText: extractAssistantText(page.data),
        };
      }
      case "opencode_get_task_status": {
        const taskId = textArg(args, "taskId");
        return safeTask(await this.tracker.get(taskId));
      }
      case "opencode_cancel_task": {
        const taskId = textArg(args, "taskId");
        return safeTask(await this.tracker.cancel(taskId));
      }
      default:
        throw new ValidationError("Unknown tool: " + name);
    }
  }

  async handle(method: string, params: unknown): Promise<{ result: unknown; isError: boolean; message?: string }> {
    if (method === "initialize") {
      const requested = params !== null && typeof params === "object"
        ? (params as Record<string, unknown>)["protocolVersion"]
        : undefined;
      const protocolVersion = typeof requested === "string" ? requested : "2025-03-26";
      return {
        result: {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "nexus-opencode-bridge", version: "0.1.0" },
        },
        isError: false,
      };
    }
    if (method === "notifications/initialized" || method === "notifications/cancelled") {
      return { result: null, isError: false };
    }
    if (method === "tools/list") {
      return { result: { tools: this.tools() }, isError: false };
    }
    if (method === "tools/call") {
      if (params === null || typeof params !== "object") throw new ValidationError("tools/call params must be an object");
      const args = params as Record<string, unknown>;
      const name = args["name"];
      if (typeof name !== "string") throw new ValidationError("tools/call requires a tool name");
      const toolArgs = (args["arguments"] ?? {}) as Record<string, unknown>;
      if (typeof toolArgs !== "object" || toolArgs === null) throw new ValidationError("tools/call arguments must be an object");
      const tool = TOOLS.get(name);
      if (tool === undefined) throw new ValidationError("Unknown tool: " + name);
      if (!this.config.toolAllowlist.includes(name as never)) throw new ValidationError("Tool is not enabled: " + name);
      validateToolArguments(toolArgs, tool.inputSchema);
      try {
        const result = await this.callTool(name, toolArgs);
        return { result: { content: [{ type: "text", text: JSON.stringify(result, null, 2) }], isError: false }, isError: false };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.warn("bridge.tool.failed", { tool: name, message });
        return { result: { content: [{ type: "text", text: message }], isError: true }, isError: true };
      }
    }
    if (method === "ping") return { result: {}, isError: false };
    throw new ValidationError("Method not found: " + method);
  }
}
