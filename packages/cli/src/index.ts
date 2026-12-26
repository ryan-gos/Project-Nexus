import { CONTRACT_VERSION, NEXUS_VERSION } from "@nexus/contracts";
import { NexusKernel } from "@nexus/core";
import { Migrator, SqliteDatabase, createLogger, infrastructureMigrations } from "@nexus/infrastructure";
import { basename, resolve } from "node:path";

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
  "  doctor                   Check runtime prerequisites",
  "  help                     Show this help",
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

function runDoctor(io: CliIo): number {
  const nodeVersion = process.versions.node;
  const major = Number(nodeVersion.split(".")[0]);
  const checks = [
    { name: "node>=24", ok: major >= 24, detail: nodeVersion },
    { name: "contract", ok: true, detail: CONTRACT_VERSION },
    { name: "platform", ok: true, detail: `${process.platform}/${process.arch}` },
  ];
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
      case "doctor":
        return runDoctor(io);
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
