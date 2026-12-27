import {
  CONTRACT_VERSION,
  NEXUS_VERSION,
  NexusError,
  SessionError,
  SessionRoles,
  ValidationError,
  createId,
  toNexusError,
  type AppendMessageInput,
  type ResumeOptions,
  type SessionMessage,
  type SessionRole,
} from "@nexus/contracts";
import { ConfigService, NexusKernel } from "@nexus/core";
import {
  Migrator,
  SqliteDatabase,
  SqliteSessionStore,
  createLogger,
  infrastructureMigrations,
} from "@nexus/infrastructure";
import { stat } from "node:fs/promises";
import { basename, resolve } from "node:path";
import {
  runProductRunCommand,
  runSessionCreateCommand,
  runSessionDeleteCommand,
} from "./product.js";
import { runSkillsCommand } from "./omniroute-skills.js";

export interface CliIo {
  out(line: string): void;
  err(line: string): void;
}

export const defaultCliIo: CliIo = {
  out: (line) => {
    process.stdout.write(`${line}\n`);
  },
  err: (line) => {
    process.stderr.write(`${line}\n`);
  },
};

export const USAGE = [
  "Project Nexus CLI",
  "",
  "Usage: nexus <command> [options]",
  "",
  "Commands:",
  "  version                  Print CLI and contract versions",
  "  init [dir] [--name n]    Create a workspace (default: ./nexus-workspace)",
  "  status [dir]             Show workspace manifest and files (default: .)",
  "  migrate [--db path]      Apply database migrations (default: ./nexus.db)",
  "  session <subcommand>     Manage persisted sessions (list, show, append, checkpoint, resume, archive, restore)",
  "  session create/delete    Create or delete a persisted session",
  "  skills <subcommand>     Discover or run OmniRoute skills (discover, run)",
  '  run "<task>" [options]   Run an agent task and print the result (default agent: echo.agent)',
  "  doctor                   Check runtime prerequisites",
  "  help                     Show this help",
].join("\n");

const SESSION_USAGE = [
  "Usage: nexus session <subcommand> [options]",
  "",
  "Subcommands:",
  "  list [--db path] [--json]                                  List non-deleted sessions",
  "  show <id> [--db path] [--json]                             Show a session, messages and checkpoints",
  '  append <id> --role user|assistant|system|tool --text "..." Append a message and print its sequence',
  "  checkpoint <id> --state '<json>' [--id cp-id] [--sequence n] Save a checkpoint",
  "  resume <id> [--checkpoint id] [--from-sequence n] [--json] Resume a session from a cursor",
  "  archive <id> [--db path]                                   Archive a session",
  "  restore <id> [--db path]                                   Restore an archived session",
  "  create [--title t] [--db path] [--json]                    Create a session and print its id",
  "  delete <id> [--db path]                                    Delete a session",
  "",
  "Default database: --db, else NEXUS_DB, else ./nexus.db",
].join("\n");

interface ParsedArgs {
  positionals: string[];
  flags: Record<string, string>;
}

function parseArgs(args: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string> = {};
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) continue;
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    const equalsIndex = arg.indexOf("=");
    if (equalsIndex >= 0) {
      flags[arg.slice(2, equalsIndex)] = arg.slice(equalsIndex + 1);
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

function createCliKernel(): NexusKernel {
  return new NexusKernel({
    logger: createLogger({
      level: "error",
      module: "nexus.cli",
      sinks: [() => undefined],
    }),
  });
}

async function runInit(args: string[], flags: Record<string, string>, io: CliIo): Promise<number> {
  const directory = resolve(args[0] ?? "nexus-workspace");
  const name = flags.name ?? basename(directory);
  const kernel = createCliKernel();
  const workspace = await kernel.workspaces.create({ root: directory, name });
  io.out(
    JSON.stringify(
      { ok: true, action: "workspace.created", root: workspace.root, workspace: workspace.manifest },
      null,
      2,
    ),
  );
  return 0;
}

async function runStatus(args: string[], io: CliIo): Promise<number> {
  const directory = resolve(args[0] ?? ".");
  const kernel = createCliKernel();
  const workspace = await kernel.workspaces.open(directory);
  const files = await workspace.listFiles();
  io.out(
    JSON.stringify(
      { ok: true, root: workspace.root, workspace: workspace.manifest, files },
      null,
      2,
    ),
  );
  return 0;
}

async function runMigrate(flags: Record<string, string>, io: CliIo): Promise<number> {
  const location = resolve(flags.db ?? "nexus.db");
  const database = new SqliteDatabase({ location });
  try {
    const migrator = new Migrator(database, infrastructureMigrations);
    const result = await migrator.up();
    const status = await migrator.status();
    io.out(
      JSON.stringify(
        {
          ok: true,
          database: location,
          applied: result.applied.map((migration) => migration.id),
          skipped: result.skipped,
          pending: status.pending,
        },
        null,
        2,
      ),
    );
    return 0;
  } finally {
    await database.close();
  }
}

// ---------------------------------------------------------------------------
// Session commands (Wave 02-E)
// ---------------------------------------------------------------------------

function resolveDefaultDbPath(): string {
  // Read NEXUS_DB through ConfigService so CLI source never reads the environment directly
  // (hard rule 9). parseEnvConfig maps NEXUS_DB to the flat key "db".
  const config = new ConfigService();
  const configured = config.get<unknown>("db");
  if (typeof configured === "string" && configured.trim().length > 0) return resolve(configured);
  return resolve("nexus.db");
}

function resolveDbLocation(flags: Record<string, string>): string {
  if (flags.db !== undefined && flags.db.trim().length > 0) return resolve(flags.db);
  return resolveDefaultDbPath();
}

function formatSessionError(error: unknown): string {
  const normalized = error instanceof NexusError ? error : toNexusError(error);
  return `error: ${normalized.code} ${normalized.message}`;
}

function requireSessionId(positionals: string[], subcommand: string): string {
  const id = positionals[1];
  if (id === undefined || id.trim().length === 0) {
    throw new ValidationError(`Missing session id for "session ${subcommand}"`, {
      details: { subcommand },
    });
  }
  return id;
}

function parseNonNegativeInteger(raw: string, flag: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new ValidationError(`--${flag} must be a non-negative integer`, {
      details: { option: flag, value: raw },
    });
  }
  return Number(raw);
}

function parseJsonObject(raw: string, flag: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ValidationError(`Invalid JSON for --${flag}: ${message}`, {
      cause: error,
      details: { option: flag },
    });
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new ValidationError(`--${flag} must be a JSON object`, { details: { option: flag } });
  }
  return parsed as Record<string, unknown>;
}

async function withSessionStore<T>(
  flags: Record<string, string>,
  json: boolean,
  io: CliIo,
  work: (store: SqliteSessionStore) => Promise<T>,
): Promise<T> {
  const location = resolveDbLocation(flags);
  const database = new SqliteDatabase({ location });
  try {
    const migrator = new Migrator(database, infrastructureMigrations);
    const plan = await migrator.up();
    const applied = plan.applied.length;
    const skipped = plan.skipped.length;
    if (!json && applied + skipped > 0) {
      io.err(`migrations: applied ${applied}, skipped ${skipped}`);
    }
    const store = new SqliteSessionStore(database);
    return await work(store);
  } finally {
    await database.close();
  }
}

async function runSessionList(
  flags: Record<string, string>,
  json: boolean,
  io: CliIo,
): Promise<void> {
  await withSessionStore(flags, json, io, async (store) => {
    const sessions = await store.list();
    const entries: {
      id: string;
      status: string;
      title: string | null;
      updatedAt: string;
      messageCount: number;
    }[] = [];
    for (const session of sessions) {
      const messages = await store.messages(session.id);
      entries.push({
        id: session.id,
        status: session.status ?? "active",
        title: session.title ?? null,
        updatedAt: session.updatedAt,
        messageCount: messages.length,
      });
    }
    if (json) {
      io.out(JSON.stringify(entries, null, 2));
      return;
    }
    if (entries.length === 0) {
      io.out("(no sessions)");
      return;
    }
    io.out("id\tstatus\tmessages\tupdatedAt\ttitle");
    for (const entry of entries) {
      io.out(
        `${entry.id}\t${entry.status}\t${entry.messageCount}\t${entry.updatedAt}\t${entry.title ?? "(untitled)"}`,
      );
    }
  });
}

async function runSessionShow(
  positionals: string[],
  flags: Record<string, string>,
  json: boolean,
  io: CliIo,
): Promise<void> {
  const id = requireSessionId(positionals, "show");
  await withSessionStore(flags, json, io, async (store) => {
    const session = await store.get(id);
    if (session === undefined) {
      throw new SessionError(`Session "${id}" was not found`, {
        details: { sessionId: id, category: "not-found" },
      });
    }
    let messages: SessionMessage[] = [];
    let checkpoints: { id: string; sequence: number; createdAt: string }[] = [];
    if (session.status !== "deleted") {
      messages = await store.messages(id);
      checkpoints = (await store.listCheckpoints(id)).map((checkpoint) => ({
        id: checkpoint.id,
        sequence: checkpoint.sequence,
        createdAt: checkpoint.createdAt,
      }));
    }
    if (json) {
      io.out(JSON.stringify({ session, messages, checkpoints }, null, 2));
      return;
    }
    io.out(`session: ${session.id}`);
    io.out(`status: ${session.status ?? "active"}`);
    io.out(`title: ${session.title ?? "(untitled)"}`);
    io.out(`createdAt: ${session.createdAt}`);
    io.out(`updatedAt: ${session.updatedAt}`);
    io.out(`messages: ${messages.length}`);
    for (const message of messages) {
      const runSuffix = message.runId !== undefined ? ` run=${message.runId}` : "";
      io.out(
        `#${message.sequence ?? 0} ${message.role} ${message.createdAt}${runSuffix}: ${message.content}`,
      );
    }
    if (checkpoints.length === 0) {
      io.out("checkpoints: none");
    } else {
      for (const checkpoint of checkpoints) {
        io.out(
          `checkpoint: ${checkpoint.id} sequence=${checkpoint.sequence} createdAt=${checkpoint.createdAt}`,
        );
      }
    }
  });
}

async function runSessionAppend(
  positionals: string[],
  flags: Record<string, string>,
  json: boolean,
  io: CliIo,
): Promise<void> {
  const id = requireSessionId(positionals, "append");
  const role = flags.role;
  if (role === undefined || !(SessionRoles as readonly string[]).includes(role)) {
    throw new ValidationError(
      `Invalid or missing --role (expected one of: ${SessionRoles.join(", ")})`,
      { details: { option: "role", value: role } },
    );
  }
  const content = flags.text;
  if (content === undefined) {
    throw new ValidationError('Missing required --text for "session append"', {
      details: { option: "text" },
    });
  }
  const input: AppendMessageInput = { role: role as SessionRole, content };
  if (flags["run-id"] !== undefined) input.runId = flags["run-id"];
  await withSessionStore(flags, json, io, async (store) => {
    const message = await store.appendMessage(id, input);
    io.out(String(message.sequence ?? 0));
  });
}

async function runSessionCheckpoint(
  positionals: string[],
  flags: Record<string, string>,
  json: boolean,
  io: CliIo,
): Promise<void> {
  const id = requireSessionId(positionals, "checkpoint");
  const rawState = flags.state;
  if (rawState === undefined) {
    throw new ValidationError('Missing required --state for "session checkpoint"', {
      details: { option: "state" },
    });
  }
  const state = parseJsonObject(rawState, "state");
  const checkpointId = flags.id !== undefined ? flags.id : createId();
  await withSessionStore(flags, json, io, async (store) => {
    let sequence: number;
    if (flags.sequence !== undefined) {
      sequence = parseNonNegativeInteger(flags.sequence, "sequence");
    } else {
      const messages = await store.messages(id);
      const last = messages[messages.length - 1];
      sequence = last?.sequence ?? 0;
    }
    const saved = await store.saveCheckpoint({
      id: checkpointId,
      sessionId: id,
      sequence,
      createdAt: new Date().toISOString(),
      state,
    });
    io.out(`checkpoint: ${saved.id} sequence: ${saved.sequence}`);
  });
}

async function runSessionResume(
  positionals: string[],
  flags: Record<string, string>,
  json: boolean,
  io: CliIo,
): Promise<void> {
  const id = requireSessionId(positionals, "resume");
  const options: ResumeOptions = {};
  if (flags.checkpoint !== undefined) options.checkpointId = flags.checkpoint;
  if (flags["from-sequence"] !== undefined) {
    options.fromSequence = parseNonNegativeInteger(flags["from-sequence"], "from-sequence");
  }
  await withSessionStore(flags, json, io, async (store) => {
    const result = await store.resume(id, options);
    if (json) {
      io.out(JSON.stringify(result, null, 2));
      return;
    }
    io.out(`session: ${result.session.id}`);
    io.out(`messages: ${result.messages.length}`);
    io.out(`nextSequence: ${result.nextSequence}`);
    io.out(`checkpoint: ${result.checkpoint?.id ?? "none"}`);
  });
}

async function runSessionStatusTransition(
  subcommand: "archive" | "restore",
  positionals: string[],
  flags: Record<string, string>,
  json: boolean,
  io: CliIo,
): Promise<void> {
  const id = requireSessionId(positionals, subcommand);
  await withSessionStore(flags, json, io, async (store) => {
    const session =
      subcommand === "archive" ? await store.archive(id) : await store.restore(id);
    io.out(`status: ${session.status ?? "active"}`);
  });
}

async function runSessionCommand(args: string[], io: CliIo): Promise<number> {
  const { positionals, flags } = parseArgs(args);
  const subcommand = positionals[0] ?? "help";
  const json = flags.json === "true";
  try {
    switch (subcommand) {
      case "help":
      case "--help":
      case "-h":
        io.out(SESSION_USAGE);
        return 0;
      case "list":
        await runSessionList(flags, json, io);
        return 0;
      case "show":
        await runSessionShow(positionals, flags, json, io);
        return 0;
      case "append":
        await runSessionAppend(positionals, flags, json, io);
        return 0;
      case "checkpoint":
        await runSessionCheckpoint(positionals, flags, json, io);
        return 0;
      case "resume":
        await runSessionResume(positionals, flags, json, io);
        return 0;
      case "archive":
        await runSessionStatusTransition("archive", positionals, flags, json, io);
        return 0;
      case "restore":
        await runSessionStatusTransition("restore", positionals, flags, json, io);
        return 0;
      case "create":
        return await runSessionCreateCommand(positionals, flags, json, io);
      case "delete":
        return await runSessionDeleteCommand(positionals, flags, json, io);
      default:
        io.err(`Unknown session command: ${subcommand}`);
        io.err(SESSION_USAGE);
        return 2;
    }
  } catch (error) {
    io.err(formatSessionError(error));
    return 1;
  }
}

// ---------------------------------------------------------------------------
// Doctor
// ---------------------------------------------------------------------------

interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
}

async function sessionStoreCheck(flags: Record<string, string>): Promise<DoctorCheck> {
  const location = resolveDbLocation(flags);
  try {
    await stat(location);
  } catch {
    return { name: "session-store", ok: true, detail: `no database at ${location}` };
  }
  let database: SqliteDatabase | undefined;
  try {
    database = new SqliteDatabase({ location });
    const tables = await database.query<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table'",
    );
    const tableNames = new Set(tables.map((row) => row.name));
    const required = ["nexus_sessions", "nexus_session_messages", "nexus_session_checkpoints"];
    const missingTables = required.filter((table) => !tableNames.has(table));
    if (missingTables.length > 0) {
      return {
        name: "session-store",
        ok: false,
        detail: `missing tables: ${missingTables.join(", ")}`,
      };
    }
    if (!tableNames.has("nexus_schema_migrations")) {
      return {
        name: "session-store",
        ok: false,
        detail: "missing migrations table: nexus_schema_migrations",
      };
    }
    const appliedRows = await database.query<{ id: string }>(
      "SELECT id FROM nexus_schema_migrations",
    );
    const appliedIds = new Set(appliedRows.map((row) => row.id));
    const pending = infrastructureMigrations.map((migration) => migration.id).filter(
      (id) => !appliedIds.has(id),
    );
    if (pending.length > 0) {
      return {
        name: "session-store",
        ok: false,
        detail: `pending migrations: ${pending.join(", ")}`,
      };
    }
    return {
      name: "session-store",
      ok: true,
      detail: `database: ${location} (${required.length} tables, ${appliedIds.size} migrations)`,
    };
  } catch (error) {
    const normalized = error instanceof NexusError ? error : toNexusError(error);
    return {
      name: "session-store",
      ok: false,
      detail: `cannot read database: ${normalized.message}`,
    };
  } finally {
    if (database !== undefined) {
      try {
        await database.close();
      } catch {
        // Best-effort close; the diagnostic result is already computed.
      }
    }
  }
}

async function runDoctor(flags: Record<string, string>, io: CliIo): Promise<number> {
  const nodeVersion = process.versions.node;
  const major = Number(nodeVersion.split(".")[0]);
  const checks: DoctorCheck[] = [
    { name: "node>=24", ok: major >= 24, detail: nodeVersion },
    { name: "contract", ok: true, detail: CONTRACT_VERSION },
    { name: "platform", ok: true, detail: `${process.platform}/${process.arch}` },
  ];
  checks.push(await sessionStoreCheck(flags));
  const ok = checks.every((check) => check.ok);
  io.out(JSON.stringify({ ok, node: nodeVersion, checks }, null, 2));
  return ok ? 0 : 1;
}

export async function runCli(argv: string[], io: CliIo = defaultCliIo): Promise<number> {
  const { positionals, flags } = parseArgs(argv);
  const command = positionals[0] ?? "help";
  try {
    switch (command) {
      case "help":
      case "--help":
      case "-h":
        io.out(USAGE);
        return 0;
      case "version":
        io.out(`nexus ${NEXUS_VERSION} (contract ${CONTRACT_VERSION})`);
        return 0;
      case "init":
        return await runInit(positionals.slice(1), flags, io);
      case "status":
        return await runStatus(positionals.slice(1), io);
      case "migrate":
        return await runMigrate(flags, io);
      case "session":
        return await runSessionCommand(argv.slice(1), io);
      case "skills":
        return await runSkillsCommand(argv.slice(1), io);
      case "run":
        return await runProductRunCommand(positionals.slice(1), flags, io);
      case "doctor":
        return await runDoctor(flags, io);
      default:
        io.err(`Unknown command: ${command}`);
        io.err(USAGE);
        return 2;
    }
  } catch (error) {
    io.err(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    return 1;
  }
}

export { createVendorProviderFactory, vendorProviderDescriptor, type VendorProviderOptions, type VendorAuthType } from "./providers/vendor-provider.js";
