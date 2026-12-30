import {
  AgentError,
  ValidationError,
  createId,
  isSemVer,
  parseSemVer,
  type AgentAdapter,
  type AgentDescriptor,
  type AgentFactory,
  type AgentRequest,
  type AgentResponse,
  type AgentRunOptions,
  type Logger,
  type ReadonlyConfig,
  type ToolCall,
  type ToolDefinition,
} from "@nexus/contracts";
import {
  AgentRegistry,
  AgentRuntime,
  ConfigService,
  ToolRegistry,
  type ToolBinding,
  type ToolCatalog,
  type ToolSource,
} from "@nexus/core";
import { createLogger } from "@nexus/infrastructure";

/** Registered id of the OmniRoute tool source inside the Nexus {@link ToolRegistry}. */
export const OMNIROUTE_SOURCE_ID = "omniroute";
/** Agent id the OmniRoute skill catalog is exposed under. */
export const OMNIROUTE_AGENT_ID = "omniroute.skills";

const AGENT_CARD_PATH = "/.well-known/agent.json";
const RPC_PATH = "/a2a";
const DEFAULT_BASE_URL = "http://localhost:20128";
const COMPATIBLE_MAJOR = 3;
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_MESSAGE_LENGTH = 8_000;
const MAX_RESPONSE_BYTES = 1_048_576;
const MAX_TOOL_NAME_LENGTH = 64;
const MAX_DESCRIPTION_LENGTH = 400;
const MAX_REMOTE_TEXT_LENGTH = 300;
const SKILL_ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;
const TOOL_PREFIX = "omniroute_";
const REDACTED = "[redacted]";
const CONFIG_SKILLS_KEY = "omniroute_skills";
const CONFIG_URL_KEY = "omniroute_url";
const CONFIG_API_KEY_KEY = "omniroute_api_key";
const CONFIG_TIMEOUT_KEY = "omniroute_timeout_ms";
const SKILLS_USAGE = [
  "Usage: nexus skills <subcommand> [options]",
  "",
  "Subcommands:",
  "  discover [--json]                       Discover and list OmniRoute skills",
  '  run --skill <id> "<message>" [options]  Run one skill through the Nexus tool registry',
  "",
  "Options:",
  "  --skill <id>      Skill id granted for this run (must be allowlisted in config)",
  "  --timeout <ms>    Positive run budget in milliseconds",
  "  --json            Print machine-readable output",
  "",
  "Config: NEXUS_OMNIROUTE_URL, NEXUS_OMNIROUTE_SKILLS, NEXUS_OMNIROUTE_TIMEOUT_MS.",
].join("\n");

interface OmniRouteSkill {
  id: string;
  name: string;
  description?: string;
}

/** Construction options for {@link OmniRouteSkillAdapter}. */
export interface OmniRouteSkillOptions {
  /** Gateway origin. Defaults to `http://localhost:20128`; plain `http:` is loopback-only. */
  baseUrl?: string;
  /** Optional gateway credential; sent only to the configured origin and never surfaced. */
  apiKey?: string;
  /** Per-call budget in milliseconds covering connect, body read and parse. */
  timeoutMs?: number;
  /** Injectable fetch, used by tests and by hosts that own their transport. */
  fetch?: typeof fetch;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return (
    normalized === "localhost" ||
    normalized === "127.0.0.1" ||
    normalized === "[::1]" ||
    normalized === "::1" ||
    normalized.endsWith(".localhost")
  );
}

function agentFailure(message: string, reason: string, cause?: unknown): AgentError {
  return new AgentError(message, {
    details: { category: "agent-failed", reason },
    ...(cause === undefined ? {} : { cause }),
  });
}

/**
 * Discovers and executes OmniRoute A2A skills as Nexus tools.
 *
 * - `discover()` reads `/.well-known/agent.json`, requires a compatible `3.x` semver and maps
 *   every advertised skill to an `omniroute_<id>` {@link ToolDefinition} whose only argument is a
 *   required `message` string (`additionalProperties: false`). The skill id is captured by the
 *   adapter, so a caller can never redirect a tool to another skill.
 * - Execution posts a JSON-RPC 2.0 `message/send` to the configured origin only, validates the
 *   request id, task state and text artifacts, and returns the joined text.
 * - The optional credential is a private field: it is never placed in tool definitions, results,
 *   error details or logs, and any echoed occurrence in remote text is redacted.
 * - Non-loopback `http:` origins are rejected at construction; the agent card's own `url` is
 *   never followed, and redirects are refused.
 */
export class OmniRouteSkillAdapter implements ToolSource {
  readonly id = OMNIROUTE_SOURCE_ID;
  private readonly baseUrl: URL;
  private readonly apiKey?: string;
  private readonly timeoutMs: number;
  private readonly doFetch: typeof fetch;

  constructor(options: OmniRouteSkillOptions = {}) {
    const raw = options.baseUrl ?? DEFAULT_BASE_URL;
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch (cause) {
      throw new ValidationError(`Invalid OmniRoute baseUrl "${raw}"`, {
        details: { option: "baseUrl" },
        cause,
      });
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new ValidationError(`OmniRoute baseUrl must use http or https, received "${parsed.protocol}"`, {
        details: { option: "baseUrl", protocol: parsed.protocol },
      });
    }
    if (parsed.protocol === "http:" && !isLoopbackHost(parsed.hostname)) {
      throw new ValidationError("OmniRoute baseUrl must use https unless it targets loopback", {
        details: { option: "baseUrl", host: parsed.hostname },
      });
    }
    if (options.apiKey !== undefined && typeof options.apiKey !== "string") {
      throw new ValidationError("OmniRoute apiKey must be a string", { details: { option: "apiKey" } });
    }
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (typeof timeoutMs !== "number" || !Number.isInteger(timeoutMs) || timeoutMs <= 0) {
      throw new ValidationError("OmniRoute timeoutMs must be a positive integer", {
        details: { option: "timeoutMs", value: timeoutMs },
      });
    }
    this.baseUrl = parsed;
    if (options.apiKey !== undefined) this.apiKey = options.apiKey;
    this.timeoutMs = timeoutMs;
    this.doFetch = options.fetch ?? fetch;
  }

  async discover(signal?: AbortSignal): Promise<ToolCatalog> {
    const card = await this.requestJson(AGENT_CARD_PATH, { method: "GET" }, signal);
    const version = assertAgentCard(card);
    const tools = readSkills(card).map((skill) => ({
      definition: skillDefinition(this.redactSkill(skill)),
      execute: (args: Record<string, unknown>, callSignal: AbortSignal): Promise<string> =>
        this.executeSkill(skill.id, args, callSignal),
    }));
    return { version, tools };
  }

  private async requestJson(path: string, init: RequestInit, signal?: AbortSignal): Promise<unknown> {
    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    const combined = signal === undefined ? timeoutSignal : AbortSignal.any([signal, timeoutSignal]);
    const headers = new Headers(init.headers);
    headers.set("content-type", "application/json");
    if (this.apiKey !== undefined) headers.set("authorization", `Bearer ${this.apiKey}`);
    let response: Response;
    try {
      response = await this.guarded(
        this.doFetch(new URL(path, this.baseUrl), {
          ...init,
          headers,
          signal: combined,
          redirect: "error",
        }),
        signal,
        timeoutSignal,
      );
    } catch (cause) {
      throw this.mapTransport(signal, timeoutSignal, cause);
    }
    let text: string;
    try {
      text = await this.readResponseBody(response, signal, timeoutSignal);
    } catch (cause) {
      throw this.mapTransport(signal, timeoutSignal, cause);
    }
    if (!response.ok) {
      throw new AgentError(`OmniRoute responded with HTTP ${response.status}: ${this.redact(text).slice(0, MAX_REMOTE_TEXT_LENGTH)}`, {
        details: { category: "agent-failed", reason: "remote", status: response.status },
      });
    }
    try {
      return JSON.parse(text) as unknown;
    } catch (cause) {
      throw agentFailure("OmniRoute returned a non-JSON payload", "protocol", cause);
    }
  }

  private async readResponseBody(
    response: Response,
    signal: AbortSignal | undefined,
    timeoutSignal: AbortSignal,
  ): Promise<string> {
    if (response.body === null) return "";

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let byteLength = 0;
    const cancelReader = (): void => {
      void reader.cancel().catch(() => undefined);
    };
    const onAbort = (): void => cancelReader();
    const throwIfAborted = (): void => {
      if (signal?.aborted === true || timeoutSignal.aborted) {
        throw this.mapTransport(signal, timeoutSignal, signal?.reason ?? timeoutSignal.reason);
      }
    };
    signal?.addEventListener("abort", onAbort);
    timeoutSignal.addEventListener("abort", onAbort);

    try {
      while (true) {
        throwIfAborted();
        const result = await this.guarded(reader.read(), signal, timeoutSignal);
        throwIfAborted();
        if (result.done) break;

        byteLength += result.value.byteLength;
        if (byteLength > MAX_RESPONSE_BYTES) {
          cancelReader();
          throw agentFailure("OmniRoute response exceeded the size limit", "protocol");
        }
        chunks.push(result.value);
      }
    } catch (cause) {
      cancelReader();
      throw cause;
    } finally {
      signal?.removeEventListener("abort", onAbort);
      timeoutSignal.removeEventListener("abort", onAbort);
    }

    const bytes = new Uint8Array(byteLength);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder().decode(bytes);
  }

  /**
   * Races a transport promise against the per-call budget, so a transport that ignores the
   * abort signal still cannot outlive `timeoutMs`. The guard timer is cleared as soon as the
   * work settles to avoid leaving a pending rejection behind.
   */
  private async guarded<T>(work: Promise<T>, signal: AbortSignal | undefined, timeoutSignal: AbortSignal): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const guard = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(
          new AgentError(`OmniRoute request exceeded ${this.timeoutMs}ms`, {
            details: { category: "timeout" },
          }),
        );
      }, this.timeoutMs);
    });
    try {
      return await Promise.race([work, guard]);
    } catch (cause) {
      throw this.mapTransport(signal, timeoutSignal, cause);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private mapTransport(signal: AbortSignal | undefined, timeoutSignal: AbortSignal, cause: unknown): AgentError {
    if (cause instanceof AgentError) return cause;
    if (signal?.aborted === true) {
      return new AgentError("OmniRoute request was cancelled", { details: { category: "cancelled" }, cause });
    }
    if (timeoutSignal.aborted) {
      return new AgentError(`OmniRoute request exceeded ${this.timeoutMs}ms`, {
        details: { category: "timeout" },
        cause,
      });
    }
    return agentFailure("OmniRoute request failed before a response was received", "transport", cause);
  }

  private redact(value: string): string {
    const key = this.apiKey;
    if (key === undefined || key.length === 0) return value;
    return value.split(key).join(REDACTED);
  }

  private redactSkill(skill: OmniRouteSkill): OmniRouteSkill {
    const redacted: OmniRouteSkill = { id: skill.id, name: this.redact(skill.name) };
    if (skill.description !== undefined) redacted.description = this.redact(skill.description);
    return redacted;
  }

  private async executeSkill(
    skillId: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<string> {
    if (!isRecord(args)) {
      throw new ValidationError(`Skill "${skillId}" arguments must be an object`, { details: { skill: skillId } });
    }
    for (const key of Object.keys(args)) {
      if (key !== "message") {
        throw new ValidationError(`Unknown argument "${key}" for skill "${skillId}"`, {
          details: { skill: skillId, option: key },
        });
      }
    }
    const message = args.message;
    if (typeof message !== "string" || message.trim().length === 0) {
      throw new ValidationError(`Skill "${skillId}" requires a non-empty "message"`, {
        details: { skill: skillId, option: "message" },
      });
    }
    if (message.length > MAX_MESSAGE_LENGTH) {
      throw new ValidationError(`Skill "message" exceeds ${MAX_MESSAGE_LENGTH} characters`, {
        details: { skill: skillId, option: "message" },
      });
    }
    const requestId = createId("omni");
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: requestId,
      method: "message/send",
      params: { skill: skillId, messages: [{ role: "user", content: message }] },
    });
    const response = await this.requestJson(RPC_PATH, { method: "POST", body }, signal);
    return this.parseRpcResult(response, requestId);
  }

  private parseRpcResult(value: unknown, requestId: string): string {
    if (!isRecord(value)) throw agentFailure("OmniRoute JSON-RPC response must be an object", "protocol");
    if (value.jsonrpc !== "2.0") throw agentFailure("OmniRoute JSON-RPC response must declare jsonrpc 2.0", "protocol");
    if (value.id !== requestId) throw agentFailure("OmniRoute JSON-RPC response id does not match the request", "protocol");
    const remoteError = value.error;
    if (isRecord(remoteError)) {
      const detail =
        typeof remoteError.message === "string" ? this.redact(remoteError.message).slice(0, MAX_REMOTE_TEXT_LENGTH) : "unspecified error";
      const code = typeof remoteError.code === "number" ? remoteError.code : undefined;
      throw new AgentError(`OmniRoute skill failed: ${detail}`, {
        details: { category: "agent-failed", reason: "remote", ...(code === undefined ? {} : { rpcCode: code }) },
      });
    }
    const result = value.result;
    if (!isRecord(result)) throw agentFailure("OmniRoute JSON-RPC response is missing a result object", "protocol");
    const task = result.task;
    if (!isRecord(task)) throw agentFailure("OmniRoute JSON-RPC result is missing a task object", "protocol");
    const state = typeof task.state === "string" ? task.state : "unknown";
    if (state !== "completed") {
      throw new AgentError(`OmniRoute skill task did not complete (state: ${state})`, {
        details: { category: "agent-failed", reason: "remote" },
      });
    }
    const artifacts = result.artifacts;
    if (!Array.isArray(artifacts)) throw agentFailure("OmniRoute JSON-RPC result is missing an artifacts array", "protocol");
    const chunks: string[] = [];
    for (const artifact of artifacts) {
      if (!isRecord(artifact)) throw agentFailure("OmniRoute artifacts must be objects", "protocol");
      if (artifact.type !== "text") throw agentFailure(`Unsupported OmniRoute artifact type "${String(artifact.type)}"`, "protocol");
      if (typeof artifact.content !== "string") throw agentFailure("OmniRoute text artifacts must carry string content", "protocol");
      chunks.push(this.redact(artifact.content));
    }
    const output = chunks.join("\n").trim();
    if (output.length === 0) throw agentFailure("OmniRoute returned no text content", "protocol");
    return output;
  }
}

function assertAgentCard(card: unknown): string {
  if (!isRecord(card)) throw agentFailure("OmniRoute agent card must be a JSON object", "protocol");
  if (typeof card.name !== "string" || card.name.trim().length === 0) {
    throw agentFailure("OmniRoute agent card must declare a name", "protocol");
  }
  const version = card.version;
  if (typeof version !== "string" || !isSemVer(version)) {
    throw agentFailure("OmniRoute agent card must declare a semantic version", "protocol");
  }
  if (parseSemVer(version).major !== COMPATIBLE_MAJOR) {
    throw agentFailure(
      `OmniRoute version ${version} is outside the supported ${COMPATIBLE_MAJOR}.x line`,
      "protocol",
    );
  }
  return version;
}

function readSkills(card: unknown): readonly OmniRouteSkill[] {
  if (!isRecord(card)) throw agentFailure("OmniRoute agent card must be a JSON object", "protocol");
  const skills = card.skills;
  if (!Array.isArray(skills)) throw agentFailure("OmniRoute agent card must declare a skills array", "protocol");
  const result: OmniRouteSkill[] = [];
  const seen = new Set<string>();
  for (const entry of skills) {
    if (!isRecord(entry)) throw agentFailure("OmniRoute skill entries must be objects", "protocol");
    const id = entry.id;
    const name = entry.name;
    if (typeof id !== "string" || typeof name !== "string") {
      throw agentFailure("OmniRoute skill entries must declare string id and name", "protocol");
    }
    if (!SKILL_ID_PATTERN.test(id) || TOOL_PREFIX.length + id.length > MAX_TOOL_NAME_LENGTH || seen.has(id)) continue;
    seen.add(id);
    const skill: OmniRouteSkill = { id, name: name.slice(0, MAX_DESCRIPTION_LENGTH) };
    if (typeof entry.description === "string") skill.description = entry.description.slice(0, MAX_DESCRIPTION_LENGTH);
    result.push(skill);
  }
  return result;
}

function skillDefinition(skill: OmniRouteSkill): ToolDefinition {
  const base = `OmniRoute skill "${skill.name}" (${skill.id}).`;
  const description = skill.description === undefined ? base : `${base} ${skill.description}`;
  return {
    name: `${TOOL_PREFIX}${skill.id}`,
    description: description.slice(0, MAX_DESCRIPTION_LENGTH),
    parameters: {
      type: "object",
      properties: {
        message: { type: "string", description: "Request content forwarded to the OmniRoute skill." },
      },
      required: ["message"],
      additionalProperties: false,
    },
  };
}

/** Options for {@link createOmniRouteSkillsAgentFactory}. */
export interface OmniRouteSkillsAgentOptions {
  registry: ToolRegistry;
  /** Nexus-managed view over the OmniRoute source; unlisted skills map to `deny`. */
  binding: ToolBinding;
  logger?: Logger;
}

function readRequestedSkill(request: AgentRequest): string {
  const variables = request.variables;
  const options = request.options;
  const fromMetadata = isRecord(options) && isRecord(options.metadata) ? options.metadata.skill : undefined;
  const raw = variables?.skill ?? fromMetadata;
  if (typeof raw !== "string" || !SKILL_ID_PATTERN.test(raw)) {
    throw new ValidationError('OmniRoute runs require a valid skill id (variables.skill or options.metadata.skill)', {
      details: { option: "skill", value: raw },
    });
  }
  return raw;
}

/**
 * Agent factory that executes exactly one OmniRoute skill per run.
 *
 * The tool name is derived from `variables.skill`; the matching {@link AgentToolSpec} must be
 * `allow` on the injected binding, so Nexus permissions (not the model) decide what may run.
 * Remote failures are returned as an `error`-finished response with an `isError` metadata flag so
 * the run loop can account for them without leaking transport detail into the prompt.
 */
export function createOmniRouteSkillsAgentFactory(options: OmniRouteSkillsAgentOptions): AgentFactory {
  if (!isRecord(options) || !isRecord(options.registry) || !isRecord(options.binding)) {
    throw new ValidationError("OmniRoute agent factory requires a registry and a binding", {
      details: { option: "options" },
    });
  }
  const registry = options.registry;
  const binding = options.binding;
  const descriptor: AgentDescriptor = {
    id: OMNIROUTE_AGENT_ID,
    name: "OmniRoute Skill Agent",
    version: "1.0.0",
    contractVersion: "1.1.0",
    description: "Executes one discovery-backed OmniRoute skill per run through the Nexus tool registry.",
    capabilities: [{ id: "tools", version: "1.0.0" }],
  };
  return {
    agentId: OMNIROUTE_AGENT_ID,
    create(): AgentAdapter {
      return {
        descriptor,
        async run(request: AgentRequest, runOptions: AgentRunOptions = {}): Promise<AgentResponse> {
          const skill = readRequestedSkill(request);
          const toolName = `${TOOL_PREFIX}${skill}`;
          const spec = binding.list().find((entry) => entry.name === toolName);
          if (spec === undefined) {
            throw new ValidationError(`Skill "${skill}" is not available from OmniRoute`, { details: { skill } });
          }
          if (spec.permission !== "allow") {
            throw new AgentError(`Tool "${toolName}" is not allowed (${spec.permission})`, {
              details: {
                category: "tool-denied",
                tool: toolName,
                decision: spec.permission === "deny" ? "denied" : "needs-approval",
              },
            });
          }
          const call: ToolCall = { id: createId("call"), name: toolName, arguments: { message: request.input } };
          try {
            const result = await binding.invoke(call, runOptions.signal);
            return { output: result.content, finishReason: "stop", metadata: { tool: toolName, toolCallId: call.id } };
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return {
              output: message,
              finishReason: "error",
              metadata: { tool: toolName, toolCallId: call.id, isError: true },
            };
          }
        },
      };
    },
  };
}

/**
 * Reads the Nexus-managed skill allowlist from config (`NEXUS_OMNIROUTE_SKILLS`, comma-separated).
 * Invalid or missing entries are dropped and an empty result denies every skill (fail closed).
 */
export function resolveOmniRouteSkillAllowlist(config: ReadonlyConfig): readonly string[] {
  const raw = config.get<unknown>(CONFIG_SKILLS_KEY);
  if (typeof raw !== "string") return [];
  const allowlist: string[] = [];
  for (const entry of raw.split(",")) {
    const candidate = entry.trim().toLowerCase();
    if (candidate.length > 0 && SKILL_ID_PATTERN.test(candidate) && !allowlist.includes(candidate)) {
      allowlist.push(candidate);
    }
  }
  return allowlist;
}

function resolveAdapterOptions(config: ReadonlyConfig): OmniRouteSkillOptions {
  const options: OmniRouteSkillOptions = {};
  const baseUrl = config.get<unknown>(CONFIG_URL_KEY);
  if (typeof baseUrl === "string" && baseUrl.trim().length > 0) options.baseUrl = baseUrl.trim();
  const apiKey = config.get<unknown>(CONFIG_API_KEY_KEY);
  if (typeof apiKey === "string" && apiKey.length > 0) options.apiKey = apiKey;
  const rawTimeout = config.get<unknown>(CONFIG_TIMEOUT_KEY);
  const timeoutMs =
    typeof rawTimeout === "number"
      ? rawTimeout
      : typeof rawTimeout === "string" && /^\d+$/.test(rawTimeout)
        ? Number(rawTimeout)
        : undefined;
  if (timeoutMs !== undefined && Number.isInteger(timeoutMs) && timeoutMs > 0) options.timeoutMs = timeoutMs;
  return options;
}

function createSkillLogger(): Logger {
  return createLogger({ level: "error", module: "nexus.cli.skills", sinks: [() => undefined] });
}

function formatError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const code = isRecord(error) && typeof error.code === "string" ? error.code : "NEXUS_UNKNOWN";
  return `error: ${code} ${message}`;
}

function assertAllowedFlags(flags: Record<string, string>, allowed: readonly string[]): void {
  for (const key of Object.keys(flags)) {
    if (!allowed.includes(key)) {
      throw new ValidationError(`Unknown option: --${key}`, { details: { option: key } });
    }
  }
}

function parseFlags(args: string[]): { positionals: string[]; flags: Record<string, string> } {
  const positionals: string[] = [];
  const flags: Record<string, string> = {};
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) continue;
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    const equals = arg.indexOf("=");
    if (equals >= 0) {
      flags[arg.slice(2, equals)] = arg.slice(equals + 1);
      continue;
    }
    const key = arg.slice(2);
    const next = args[index + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags[key] = next;
      index += 1;
    } else {
      flags[key] = "true";
    }
  }
  return { positionals, flags };
}

function parseTimeout(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^[1-9]\d*$/.test(raw)) {
    throw new ValidationError("--timeout must be a positive integer (milliseconds)", {
      details: { option: "timeout", value: raw },
    });
  }
  return Number(raw);
}

async function runDiscoverCommand(flags: Record<string, string>, json: boolean, io: SkillIo): Promise<number> {
  assertAllowedFlags(flags, ["json"]);
  const logger = createSkillLogger();
  const registry = new ToolRegistry({ logger });
  registry.register(new OmniRouteSkillAdapter(resolveAdapterOptions(new ConfigService())));
  const catalog = await registry.refresh(OMNIROUTE_SOURCE_ID);
  const skills = catalog.tools.map((tool) => ({
    id: tool.definition.name.slice(TOOL_PREFIX.length),
    toolName: tool.definition.name,
    description: tool.definition.description ?? "",
  }));
  if (json) {
    io.out(JSON.stringify({ ok: true, provider: OMNIROUTE_SOURCE_ID, version: catalog.version, skills }, null, 2));
    return 0;
  }
  io.out(`provider: ${OMNIROUTE_SOURCE_ID} (catalog ${catalog.version}, ${skills.length} skill(s))`);
  for (const skill of skills) io.out(`${skill.toolName}\t${skill.description}`);
  return 0;
}

interface SkillIo {
  out(line: string): void;
  err(line: string): void;
}

async function runSkillCommand(
  positionals: string[],
  flags: Record<string, string>,
  json: boolean,
  io: SkillIo,
): Promise<number> {
  assertAllowedFlags(flags, ["skill", "timeout", "json"]);
  const message = positionals[0];
  if (message === undefined || message.trim().length === 0) {
    throw new ValidationError('Missing message for "skills run"', { details: { option: "message" } });
  }
  const skill = flags.skill;
  if (skill === undefined || !SKILL_ID_PATTERN.test(skill)) {
    throw new ValidationError('Missing or invalid --skill for "skills run"', {
      details: { option: "skill", value: skill },
    });
  }
  const timeoutMs = parseTimeout(flags.timeout);
  const config = new ConfigService();
  const allowlist = resolveOmniRouteSkillAllowlist(config);
  const logger = createSkillLogger();
  const registry = new ToolRegistry({ logger });
  registry.register(new OmniRouteSkillAdapter(resolveAdapterOptions(config)));
  await registry.refresh(OMNIROUTE_SOURCE_ID);
  // The Nexus allowlist holds skill ids; the registry grants tool names, so map the two here.
  const allowedToolNames = allowlist.map((entry) => `${TOOL_PREFIX}${entry}`);
  const binding = registry.bind(OMNIROUTE_SOURCE_ID, { allowedNames: allowedToolNames });
  const agents = new AgentRegistry({ logger });
  agents.registerFactory(createOmniRouteSkillsAgentFactory({ registry, binding, logger }));
  const runtime = new AgentRuntime({ registry: agents, logger });
  const spec = binding.list().find((entry) => entry.name === `${TOOL_PREFIX}${skill}`);
  if (spec === undefined) {
    throw new ValidationError(`Skill "${skill}" is not available from OmniRoute`, { details: { skill } });
  }
  try {
    const handle = await runtime.run(
      OMNIROUTE_AGENT_ID,
      { task: message, variables: { skill }, tools: [spec] },
      timeoutMs === undefined ? {} : { timeoutMs },
    );
    const response = await handle.result();
    if (json) {
      io.out(
        JSON.stringify(
          { ok: response.finishReason !== "error", skill, finishReason: response.finishReason, output: response.output },
          null,
          2,
        ),
      );
      return response.finishReason === "error" ? 1 : 0;
    }
    io.out(response.output);
    return response.finishReason === "error" ? 1 : 0;
  } finally {
    binding.revoke();
    agents.unregister(OMNIROUTE_AGENT_ID);
    registry.disposeAll();
  }
}

/**
 * Implements `nexus skills <discover|run>`: discovery lists the OmniRoute skill catalog and run
 * registers the catalog into the Nexus {@link ToolRegistry}, binds it with the config-managed
 * allowlist and executes exactly one allowlisted skill through the agent runtime.
 */
export async function runSkillsCommand(
  args: string[],
  io: { out(line: string): void; err(line: string): void },
): Promise<number> {
  const { positionals, flags } = parseFlags(args);
  const subcommand = positionals[0] ?? "help";
  const json = flags.json === "true";
  try {
    switch (subcommand) {
      case "help":
      case "--help":
      case "-h":
        io.out(SKILLS_USAGE);
        return 0;
      case "discover":
        return await runDiscoverCommand(flags, json, io);
      case "run":
        return await runSkillCommand(positionals.slice(1), flags, json, io);
      default:
        io.err(`Unknown skills command: ${subcommand}`);
        io.err(SKILLS_USAGE);
        return 2;
    }
  } catch (error) {
    io.err(formatError(error));
    return 1;
  }
}
