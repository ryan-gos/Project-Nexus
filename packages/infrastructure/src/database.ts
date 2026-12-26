import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DatabaseError, toNexusError } from "@nexus/contracts";

export type SqlParameter = string | number | bigint | boolean | null | Uint8Array;

export type SqlParams = readonly SqlParameter[];

export interface QueryExecutionResult {
  changes: number;
  lastInsertRowid?: number;
}

/**
 * Storage abstraction. Modules depend on this interface, never on a concrete driver.
 * Dialect-specific SQL belongs in migrations / repositories, not in core modules.
 */
export interface Database {
  readonly dialect: string;
  exec(sql: string): Promise<void>;
  query<T extends Record<string, unknown> = Record<string, unknown>>(sql: string, params?: SqlParams): Promise<T[]>;
  run(sql: string, params?: SqlParams): Promise<QueryExecutionResult>;
  transaction<T>(work: (tx: Database) => T | Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export interface SqliteDatabaseOptions {
  /** File path or ":memory:" (default). */
  location?: string;
}

export class SqliteDatabase implements Database {
  readonly dialect = "sqlite";
  readonly location: string;
  private readonly handle: DatabaseSync;
  private inTransaction = false;
  private closed = false;

  constructor(options: SqliteDatabaseOptions = {}) {
    this.location = options.location ?? ":memory:";
    let handle: DatabaseSync;
    try {
      if (this.location !== ":memory:") {
        mkdirSync(dirname(resolve(this.location)), { recursive: true });
      }
      handle = new DatabaseSync(this.location);
    } catch (error) {
      const normalized = toNexusError(error);
      throw new DatabaseError(`Unable to open SQLite database "${this.location}": ${normalized.message}`, {
        cause: error,
        details: { operation: "open", location: this.location },
      });
    }
    this.handle = handle;
  }

  async exec(sql: string): Promise<void> {
    this.ensureOpen();
    try {
      this.handle.exec(sql);
    } catch (error) {
      throw this.wrap("exec", error, sql);
    }
  }

  async query<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params: SqlParams = [],
  ): Promise<T[]> {
    this.ensureOpen();
    try {
      const statement = this.handle.prepare(sql);
      const rows = statement.all(...toDriverParams(params));
      return rows.map((row) => ({ ...row })) as T[];
    } catch (error) {
      throw this.wrap("query", error, sql);
    }
  }

  async run(sql: string, params: SqlParams = []): Promise<QueryExecutionResult> {
    this.ensureOpen();
    try {
      const statement = this.handle.prepare(sql);
      const result = statement.run(...toDriverParams(params));
      return {
        changes: Number(result.changes),
        lastInsertRowid: Number(result.lastInsertRowid),
      };
    } catch (error) {
      throw this.wrap("run", error, sql);
    }
  }

  async transaction<T>(work: (tx: Database) => T | Promise<T>): Promise<T> {
    this.ensureOpen();
    if (this.inTransaction) {
      throw new DatabaseError("Nested transactions are not supported by SqliteDatabase");
    }
    this.inTransaction = true;
    try {
      try {
        this.handle.exec("BEGIN IMMEDIATE");
      } catch (error) {
        throw this.wrap("begin", error);
      }
      const result = await work(this);
      try {
        this.handle.exec("COMMIT");
      } catch (error) {
        throw this.wrap("commit", error);
      }
      return result;
    } catch (error) {
      try {
        this.handle.exec("ROLLBACK");
      } catch {
        // The original error is more useful than a secondary rollback failure.
      }
      throw error instanceof Error ? error : new DatabaseError(String(error), { cause: error });
    } finally {
      this.inTransaction = false;
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      this.handle.close();
    } catch (error) {
      throw this.wrap("close", error);
    }
  }

  private ensureOpen(): void {
    if (this.closed) throw new DatabaseError("Database connection is closed");
  }

  private wrap(operation: string, error: unknown, sql?: string): DatabaseError {
    const normalized = toNexusError(error);
    return new DatabaseError(`SQLite ${operation} failed: ${normalized.message}`, {
      cause: error,
      details: sql === undefined ? { operation } : { operation, sql },
    });
  }
}

function toDriverParams(params: SqlParams): (string | number | bigint | null | Uint8Array)[] {
  return params.map((value) => (typeof value === "boolean" ? (value ? 1 : 0) : value));
}
