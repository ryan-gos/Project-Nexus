import {
  AgentError,
  FinishReasons,
  NexusError,
  SessionError,
  ValidationError,
  isLogLevel,
  toNexusError,
  type AgentAdapter,
  type AgentDescriptor,
  type AgentFactory,
  type AgentProviderPort,
  type AgentRequest,
  type AgentRunOptions,
  type AgentResponse,
  type FinishReason,
  type Logger,
  type ModelRef,
  type ProviderFinishReason,
  type ProviderInvokeOptions,
  type ProviderRequest,
} from "@nexus/contracts";
import {
  AgentRegistry,
  AgentRunner,
  AgentRuntime,
  AgentSessionBridge,
  ConfigService,
  NexusKernel,
  ProviderRuntime,
} from "@nexus/core";
import {
  Migrator,
  SqliteDatabase,
  SqliteSessionStore,
  createLogger,
  infrastructureMigrations,
} from "@nexus/infrastructure";
import { resolve } from "node:path";
import { createEchoProviderFactory } from "./providers/echo-provider.js";

/**
 * Product composition root and command implementations (Wave 03, ADR-027).
 *
 * Builds the full runtime stack for the `nexus run` command (kernel, echo provider,
 * ProviderRuntime routing, built-in echo agent, AgentRuntime, optional SQLite session
 * store + AgentSessionBridge and AgentRunner) and implements the `session create` /
 * `session delete` subcommands. All errors are NexusError subclasses; environment
 * access goes through ConfigService (NEXUS_DB, NEXUS_LOG_LEVEL).
 */

const ECHO_PROVIDER_ID = "echo.echo-provider";
const ECHO_AGENT_ID = "echo.agent";
const TASK_TITLE_LIMIT = 60;
const RUN_FLAGS: readonly string[] = ["agent", "session", "db", "model", "timeout", "json", "no-session"];
const SESSION_CREATE_FLAGS: readonly string[] = ["title", "db", "json"];
const SESSION_DELETE_FLAGS: readonly string[] = ["db", "json"];

/** Minimal CLI output sink, structurally compatible with `CliIo` in index.ts. */
export interface ProductCliIo {
  out(line: string): void;
  err(line: string): void;
}

function formatProductError(error: unknown): string {
  const normalized = error instanceof NexusError ? error : toNexusError(error);
  return `error: ${normalized.code} ${normalized.message}`;
}

function assertAllowedFlags(flags: Record<string, string>, allowed: readonly string[]): void {
  for (const key of Object.keys(flags)) {
    if (!allowed.includes(key)) {
      throw new ValidationError(`Unknown option: --${key}`, { details: { option: key } });
    }
  }
}

function resolveLogLevel(config: ConfigService): Logger["level"] {
  const configured = config.get<unknown>("log_level");
  if (isLogLevel(configured)) return configured;
  return "info";
}

function resolveDefaultDbPath(config: ConfigService): string {
  const configured = config.get<unknown>("db");
  if (typeof configured === "string" && configured.trim().length > 0) return resolve(configured);
  return resolve("nexus.db");
}

function resolveDbLocation(flags: Record<string, string>, config: ConfigService): string {
  if (flags.db !== undefined && flags.db.trim().length > 0) return resolve(flags.db);
  return resolveDefaultDbPath(config);
}

interface OpenedSessionStore {
  database: SqliteDatabase;
  store: SqliteSessionStore;
}

async function openSessionStore(
  location: string,
  json: boolean,
  io: ProductCliIo,
): Promise<OpenedSessionStore> {
  const database = new SqliteDatabase({ location });
  try {
    const migrator = new Migrator(database, infrastructureMigrations);
    const plan = await migrator.up();
    const applied = plan.applied.length;
    const skipped = plan.skipped.length;
    if (!json && applied + skipped > 0) {
      io.err(`migrations: applied ${applied}, skipped ${skipped}`);
    }
    return { database, store: new SqliteSessionStore(database) };
  } catch (error) {
    try {
      await database.close();
    } catch {
      // Best-effort close; the original migration/open error wins.
    }
    throw error;
  }
}

function toAgentFinishReason(reason: ProviderFinishReason): FinishReason {
  return (FinishReasons as readonly string[]).includes(reason) ? (reason as FinishReason) : "unknown";
}

function createEchoAgentFactory(model: ModelRef): AgentFactory {
  const descriptor: AgentDescriptor = {
    id: ECHO_AGENT_ID,
    name: "Echo Agent",
    version: "1.0.0",
    capabilities: [{ id: "chat.completion", version: "1.0.0" }],
  };
  return {
    agentId: ECHO_AGENT_ID,
    create(): AgentAdapter {
      return {
        descriptor,
        async run(request: AgentRequest, runOptions?: AgentRunOptions): Promise<AgentResponse> {
          const provider = runOptions?.provider;
          if (provider === undefined) {
            throw new AgentError("Echo agent requires a provider port", {
              details: { agentId: ECHO_AGENT_ID, category: "agent-failed" },
            });
          }
          const invokeOptions: ProviderInvokeOptions = {};
          if (runOptions?.signal !== undefined) invokeOptions.signal = runOptions.signal;
          if (runOptions?.timeoutMs !== undefined) invokeOptions.timeoutMs = runOptions.timeoutMs;
          const providerRequest: ProviderRequest = {
            model,
            messages: [{ role: "user", content: request.input }],
          };
          const response = await provider.invoke(providerRequest, invokeOptions);
          return {
            output: response.content,
            finishReason: toAgentFinishReason(response.finishReason),
          };
        },
      };
    },
  };
}

interface ProductRunStack {
  runner: AgentRunner;
  runtime: ProviderRuntime;
  database?: SqliteDatabase;
  store?: SqliteSessionStore;
  close(): Promise<void>;
}

interface ProductRunStackOptions {
  dbLocation?: string;
  modelRoute?: string;
  json: boolean;
  io: ProductCliIo;
}

async function createProductRunStack(options: ProductRunStackOptions): Promise<ProductRunStack> {
  const config = new ConfigService();
  const logger = createLogger({
    level: resolveLogLevel(config),
    module: "nexus.cli.product",
    sinks: [() => undefined],
  });
  const kernel = new NexusKernel({ logger, config });
  let database: SqliteDatabase | undefined;
  let store: SqliteSessionStore | undefined;
  let runtime: ProviderRuntime | undefined;
  try {
    if (options.dbLocation !== undefined) {
      const opened = await openSessionStore(options.dbLocation, options.json, options.io);
      database = opened.database;
      store = opened.store;
    }
    kernel.providers.register(createEchoProviderFactory());
    const activeRuntime = new ProviderRuntime({
      registry: kernel.providers,
      logger: logger.child({}, "nexus.cli.provider-runtime"),
      events: kernel.events,
      defaultProvider: ECHO_PROVIDER_ID,
    });
    runtime = activeRuntime;
    await activeRuntime.createAdapter(ECHO_PROVIDER_ID);
    await activeRuntime.refreshModels(ECHO_PROVIDER_ID);
    const route = activeRuntime.resolveRoute(options.modelRoute);
    const model: ModelRef = { providerId: route.providerId, modelId: route.modelId };
    if (route.variant !== undefined) model.variant = route.variant;
    const providerPort: AgentProviderPort = {
      invoke: (request, invokeOptions) =>
        activeRuntime.invoke({ ...request, model }, invokeOptions),
      stream: (request, invokeOptions) =>
        activeRuntime.stream({ ...request, model }, invokeOptions),
    };
    const registry = new AgentRegistry({ logger });
    registry.registerFactory(createEchoAgentFactory(model));
    const agentRuntime = new AgentRuntime({
      registry,
      provider: providerPort,
      logger,
      events: kernel.events,
    });
    const bridge =
      store !== undefined ? new AgentSessionBridge({ store, events: kernel.events }) : undefined;
    const runner = new AgentRunner({
      runtime: agentRuntime,
      provider: providerPort,
      events: kernel.events,
      logger,
      ...(bridge !== undefined ? { sessions: bridge } : {}),
    });
    const close = async (): Promise<void> => {
      try {
        await activeRuntime.disposeAll();
      } catch {
        // Best-effort provider cleanup; never masks the command result.
      }
      if (database !== undefined) {
        try {
          await database.close();
        } catch {
          // Best-effort database close; never masks the command result.
        }
      }
    };
    const result: ProductRunStack = { runner, runtime: activeRuntime, close };
    if (database !== undefined) result.database = database;
    if (store !== undefined) result.store = store;
    return result;
  } catch (error) {
    if (runtime !== undefined) {
      try {
        await runtime.disposeAll();
      } catch {
        // Best-effort provider cleanup during failed stack construction.
      }
    }
    if (database !== undefined) {
      try {
        await database.close();
      } catch {
        // Best-effort database close during failed stack construction.
      }
    }
    throw error;
  }
}

/** Implements `nexus run "<task>" [options]`. Returns the CLI exit code. */
export async function runProductRunCommand(
  args: string[],
  flags: Record<string, string>,
  io: ProductCliIo,
): Promise<number> {
  const json = flags.json === "true";
  try {
    assertAllowedFlags(flags, RUN_FLAGS);
    const task = args[0];
    if (task === undefined || task.trim().length === 0) {
      throw new ValidationError('Missing task for "run"', { details: { option: "task" } });
    }
    const agentId = flags.agent ?? ECHO_AGENT_ID;
    if (agentId.trim().length === 0) {
      throw new ValidationError("--agent must be a non-empty string", {
        details: { option: "agent", value: agentId },
      });
    }
    const noSession = flags["no-session"] === "true";
    const sessionFlag = flags.session;
    if (noSession && sessionFlag !== undefined) {
      throw new ValidationError("--no-session cannot be combined with --session", {
        details: { option: "no-session" },
      });
    }
    let timeoutMs: number | undefined;
    if (flags.timeout !== undefined) {
      // A zero budget cannot be honoured against an adapter that settles in microtasks, so the
      // CLI requires a strictly positive millisecond value (Wave 03 D-W03-1).
      if (!/^[1-9]\d*$/.test(flags.timeout)) {
        throw new ValidationError("--timeout must be a positive integer (milliseconds)", {
          details: { option: "timeout", value: flags.timeout },
        });
      }
      timeoutMs = Number(flags.timeout);
    }
    const config = new ConfigService();
    let dbLocation: string | undefined;
    let existingSessionId: string | undefined;
    let createSession = false;
    if (sessionFlag !== undefined) {
      if (sessionFlag.trim().length === 0) {
        throw new ValidationError("--session must be a non-empty session id", {
          details: { option: "session", value: sessionFlag },
        });
      }
      dbLocation = resolveDbLocation(flags, config);
      existingSessionId = sessionFlag;
    } else if (!noSession && flags.db !== undefined && flags.db.trim().length > 0) {
      dbLocation = resolveDbLocation(flags, config);
      createSession = true;
    }
    const stack = await createProductRunStack({
      ...(dbLocation !== undefined ? { dbLocation } : {}),
      ...(flags.model !== undefined ? { modelRoute: flags.model } : {}),
      json,
      io,
    });
    try {
      let sessionId: string | undefined = existingSessionId;
      if (existingSessionId !== undefined && stack.store !== undefined) {
        const session = await stack.store.get(existingSessionId);
        if (session === undefined || session.status === "deleted") {
          throw new SessionError(`Session "${existingSessionId}" was not found`, {
            details: { sessionId: existingSessionId, category: "not-found" },
          });
        }
      } else if (createSession && stack.store !== undefined) {
        const title = task.length > TASK_TITLE_LIMIT ? task.slice(0, TASK_TITLE_LIMIT) : task;
        const session = await stack.store.create({ title });
        sessionId = session.id;
      }
      const runInput = sessionId !== undefined ? { task, sessionId } : { task };
      const runOptions = timeoutMs !== undefined ? { timeoutMs } : {};
      const result = await stack.runner.run(agentId, runInput, runOptions);
      if (json) {
        const payload: Record<string, unknown> = {
          runId: result.runId,
          agentId: result.agentId,
          status: result.status,
          output: result.output,
          finishReason: result.finishReason,
          checkpointIds: result.checkpointIds,
        };
        if (result.sessionId !== undefined) payload.sessionId = result.sessionId;
        io.out(JSON.stringify(payload));
      } else {
        io.out(`run: ${result.runId}`);
        io.out(result.output);
        if (result.sessionId !== undefined) io.out(`session: ${result.sessionId}`);
      }
      return 0;
    } finally {
      await stack.close();
    }
  } catch (error) {
    io.err(formatProductError(error));
    return 1;
  }
}

/** Implements `nexus session create [--title t] [--db path] [--json]`. */
export async function runSessionCreateCommand(
  positionals: string[],
  flags: Record<string, string>,
  json: boolean,
  io: ProductCliIo,
): Promise<number> {
  assertAllowedFlags(flags, SESSION_CREATE_FLAGS);
  const config = new ConfigService();
  const location = resolveDbLocation(flags, config);
  const opened = await openSessionStore(location, json, io);
  try {
    const descriptor = await opened.store.create(
      flags.title !== undefined ? { title: flags.title } : {},
    );
    if (json) {
      io.out(JSON.stringify(descriptor, null, 2));
    } else {
      io.out(descriptor.id);
    }
    return 0;
  } finally {
    await opened.database.close();
  }
}

/** Implements `nexus session delete <id> [--db path]`. */
export async function runSessionDeleteCommand(
  positionals: string[],
  flags: Record<string, string>,
  json: boolean,
  io: ProductCliIo,
): Promise<number> {
  assertAllowedFlags(flags, SESSION_DELETE_FLAGS);
  const id = positionals[1];
  if (id === undefined || id.trim().length === 0) {
    throw new ValidationError('Missing session id for "session delete"', {
      details: { subcommand: "delete" },
    });
  }
  const config = new ConfigService();
  const location = resolveDbLocation(flags, config);
  const opened = await openSessionStore(location, json, io);
  try {
    const deleted = await opened.store.delete(id);
    if (!deleted) {
      throw new SessionError(`Session "${id}" was not found`, {
        details: { sessionId: id, category: "not-found" },
      });
    }
    io.out(`deleted: ${id}`);
    return 0;
  } finally {
    await opened.database.close();
  }
}
