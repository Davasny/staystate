import { and, eq, sql } from "drizzle-orm";
import {
  ActorAlreadyExistsError,
  ActorConflictError,
  AdapterConfigError,
  InvalidSnapshotError,
} from "@/errors.js";
import type { Adapter, Snapshot } from "@/types.js";
import { BoundMachineImpl } from "../bound-machine.js";

export { BoundMachineImpl };

// ============================================================
// Type Utilities for Drizzle
// ============================================================

/**
 * System fields that are required in the table but not part of context.
 * `version` is the optimistic-concurrency version: it starts at `0` and
 * increments by exactly 1 on every save.
 */
export const SYSTEM_FIELDS = [
  "id",
  "state",
  "errorMessage",
  "createdAt",
  "updatedAt",
  "version",
] as const;
type SystemFields = (typeof SYSTEM_FIELDS)[number];

/**
 * Minimal table interface that works across all Drizzle dialects
 */
export interface DrizzleTable {
  $inferSelect: Record<string, unknown>;
}

/**
 * Extract the select type from a Drizzle table
 */
export type TableSelect<TTable> = TTable extends { $inferSelect: infer R }
  ? R
  : never;

/**
 * Extract context type from Drizzle table (excluding system fields)
 */
export type ContextFromTable<TTable> = Omit<TableSelect<TTable>, SystemFields>;

/**
 * Validate that Context matches the table's context fields
 */
export type ValidateContext<TContext, TTable> =
  TContext extends ContextFromTable<TTable>
    ? ContextFromTable<TTable> extends TContext
      ? true
      : false
    : false;

/**
 * Validate that the table carries every required system column with a
 * compatible select type: string id/state/errorMessage, Date timestamps,
 * numeric version.
 */
export type ValidateSystemColumns<TTable> =
  TableSelect<TTable> extends {
    id: string;
    state: string;
    errorMessage: string;
    createdAt: Date;
    updatedAt: Date;
    version: number;
  }
    ? true
    : false;

// ============================================================
// Types for database abstraction
// ============================================================

type UpdateQuery = Promise<unknown> & {
  returning?: (selection: unknown) => Promise<unknown[]>;
};

/**
 * Minimal database interface needed by the adapter
 * This allows for easier mocking and testing.
 */
export interface DrizzleDatabase {
  select(): {
    from(table: unknown): {
      where(condition: unknown): {
        limit(n: number): Promise<unknown[]>;
      };
    };
  };
  insert(table: unknown): {
    values(data: unknown): Promise<unknown>;
  };
  update(table: unknown): {
    set(data: unknown): {
      where(condition: unknown): UpdateQuery;
    };
  };
}

// ============================================================
// Validation / Parsing Helpers
// ============================================================

/** Drizzle columns expose `dataType`/`columnType`; other table-native keys (e.g. `enableRLS` on pg tables) do not. */
export function getColumnKeys(table: DrizzleTable): string[] {
  const record = table as unknown as Record<string, unknown>;
  const keys = Object.keys(record);
  const columnKeys = keys.filter((key) => {
    const value = record[key];
    return (
      value !== null &&
      typeof value === "object" &&
      ("dataType" in value || "columnType" in value)
    );
  });
  return columnKeys.length > 0 ? columnKeys : keys;
}

const EXPECTED_DATA_TYPES: Record<SystemFields, string> = {
  id: "string",
  state: "string",
  errorMessage: "string",
  createdAt: "date",
  updatedAt: "date",
  version: "number",
};

function validateTableColumns(table: DrizzleTable): string[] {
  const record = table as unknown as Record<string, unknown>;
  const columnKeys = getColumnKeys(table);

  const missing = SYSTEM_FIELDS.filter((field) => !columnKeys.includes(field));
  if (missing.length > 0) {
    throw new AdapterConfigError(
      `Drizzle table is missing required system column(s): ${missing.join(", ")}. ` +
        "machin requires columns id (text/uuid), state (text), errorMessage (text), " +
        "createdAt (timestamp), updatedAt (timestamp) and version (integer, default 0).",
    );
  }

  for (const field of SYSTEM_FIELDS) {
    const column = record[field] as { dataType?: unknown } | undefined;
    const dataType = column?.dataType;
    if (
      typeof dataType === "string" &&
      dataType !== EXPECTED_DATA_TYPES[field]
    ) {
      throw new AdapterConfigError(
        `Drizzle column "${field}" has incompatible type "${dataType}": ` +
          `machin expects a ${EXPECTED_DATA_TYPES[field]} column for "${field}" ` +
          "(timestamps must use a Date mode, e.g. timestamp() in Postgres or " +
          'integer({ mode: "timestamp" }) in SQLite).',
      );
    }
  }

  return columnKeys;
}

function invalidSnapshot(id: string, reason: string): InvalidSnapshotError {
  return new InvalidSnapshotError(
    `Stored snapshot for actor "${id}" is invalid: ${reason}`,
  );
}

function parseStoredDate(id: string, field: string, value: unknown): Date {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw invalidSnapshot(id, `${field} is not a valid date`);
    }
    return value;
  }
  if (typeof value === "number" || typeof value === "string") {
    const date = new Date(value);
    if (!Number.isNaN(date.getTime())) {
      return date;
    }
  }
  throw invalidSnapshot(id, `${field} must be a date`);
}

function parseStoredVersion(id: string, value: unknown): number {
  if (value === undefined || value === null) {
    return 0;
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw invalidSnapshot(id, "version must be a non-negative integer");
  }
  return value;
}

function isUniqueViolation(error: unknown): boolean {
  const seen = new Set<object>();
  let current: unknown = error;
  for (
    let depth = 0;
    depth < 5 && current !== null && typeof current === "object";
    depth += 1
  ) {
    if (seen.has(current)) {
      break;
    }
    seen.add(current);
    const record = current as Record<string, unknown>;
    if (
      record.code === "23505" ||
      record.code === 2067 ||
      record.code === 1555
    ) {
      return true;
    }
    const message = typeof record.message === "string" ? record.message : "";
    if (
      /unique constraint/i.test(message) ||
      /duplicate key/i.test(message) ||
      /violates unique/i.test(message) ||
      (/constraint failed/i.test(message) && /unique|primary/i.test(message))
    ) {
      return true;
    }
    current = record.cause;
  }
  return false;
}

function stripSystemFields(context: unknown): Record<string, unknown> {
  if (!context || typeof context !== "object" || Array.isArray(context)) {
    throw new TypeError("Actor context must be an object for SQL persistence");
  }
  const record = context as Record<string, unknown>;
  const stripped: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (!(SYSTEM_FIELDS as readonly string[]).includes(key)) {
      stripped[key] = value;
    }
  }
  return stripped;
}

// ============================================================
// Types for database abstraction
// ============================================================

/**
 * Configuration for Drizzle adapter
 */
export interface DrizzleAdapterConfig<TTable extends DrizzleTable> {
  db: DrizzleDatabase;
  table: TTable;
}

/**
 * Creates a Drizzle adapter that implements the Adapter interface.
 *
 * Concurrency: rows carry a `version` column starting at 0. Creating is a
 * single INSERT, so a duplicate id surfaces from the primary-key
 * constraint as `ActorAlreadyExistsError`. Saving a versioned snapshot
 * updates `WHERE id = ? AND version = ?` (expected = new version - 1) and
 * checks the affected row via `RETURNING` where the driver supports it,
 * so stale writers get `ActorConflictError`. Snapshots with no version
 * (legacy direct `save` calls) are written unconditionally, incrementing
 * the stored version in SQL.
 */
export class DrizzleAdapter<
  TContext,
  TStates extends string,
  TTable extends DrizzleTable,
> implements Adapter<TContext, TStates>
{
  private readonly db: DrizzleDatabase;
  private readonly table: TTable;
  private readonly contextKeys: string[];
  private readonly validStates: readonly string[] | undefined;

  constructor(
    config: DrizzleAdapterConfig<TTable>,
    contextKeys: string[],
    validStates?: readonly string[],
  ) {
    this.db = config.db;
    this.table = config.table;
    this.contextKeys = contextKeys;
    this.validStates = validStates;
  }

  async load(id: string): Promise<Snapshot<TContext, TStates> | null> {
    const tableAny = this.table as Record<string, unknown>;
    const idColumn = tableAny.id as Parameters<typeof eq>[0];

    const results = await this.db
      .select()
      .from(this.table)
      .where(eq(idColumn, id))
      .limit(1);

    const row = results[0];
    if (!row) {
      return null;
    }

    return this.parseRow(id, row as Record<string, unknown>);
  }

  private parseRow(
    requestedId: string,
    rowRecord: Record<string, unknown>,
  ): Snapshot<TContext, TStates> {
    if (typeof rowRecord.id !== "string" || rowRecord.id.length === 0) {
      throw invalidSnapshot(requestedId, "id must be a non-empty string");
    }
    if (rowRecord.id !== requestedId) {
      throw invalidSnapshot(
        requestedId,
        `id mismatch: stored row is for "${rowRecord.id}"`,
      );
    }
    if (typeof rowRecord.state !== "string" || rowRecord.state.length === 0) {
      throw invalidSnapshot(requestedId, "state must be a non-empty string");
    }
    if (this.validStates && !this.validStates.includes(rowRecord.state)) {
      throw invalidSnapshot(requestedId, `unknown state "${rowRecord.state}"`);
    }
    if (
      rowRecord.errorMessage !== undefined &&
      rowRecord.errorMessage !== null &&
      typeof rowRecord.errorMessage !== "string"
    ) {
      throw invalidSnapshot(requestedId, "errorMessage must be a string");
    }

    const context = {} as Record<string, unknown>;
    for (const key of this.contextKeys) {
      context[key] = rowRecord[key];
    }

    return {
      id: rowRecord.id,
      state: rowRecord.state as TStates,
      // Rows written before the errorMessage column existed may hold NULL.
      errorMessage: rowRecord.errorMessage ?? "",
      context: context as TContext,
      createdAt: parseStoredDate(requestedId, "createdAt", rowRecord.createdAt),
      updatedAt: parseStoredDate(requestedId, "updatedAt", rowRecord.updatedAt),
      version: parseStoredVersion(requestedId, rowRecord.version),
    };
  }

  async create(
    id: string,
    state: TStates,
    context: TContext,
  ): Promise<Snapshot<TContext, TStates>> {
    const now = new Date();

    // System fields are written last so a context value can never
    // override them, even when a caller smuggles one in at runtime.
    const insertData = {
      ...stripSystemFields(context),
      id,
      state,
      errorMessage: "",
      createdAt: now,
      updatedAt: now,
      version: 0,
    };

    try {
      await this.db.insert(this.table).values(insertData);
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ActorAlreadyExistsError(id);
      }
      throw error;
    }

    return {
      id,
      state,
      errorMessage: "",
      context,
      createdAt: now,
      updatedAt: now,
      version: 0,
    };
  }

  async save(snapshot: Snapshot<TContext, TStates>): Promise<void> {
    const tableAny = this.table as Record<string, unknown>;
    const idColumn = tableAny.id as Parameters<typeof eq>[0];

    const updateData: Record<string, unknown> = {
      ...stripSystemFields(snapshot.context),
      state: snapshot.state,
      errorMessage: snapshot.errorMessage ?? "",
      updatedAt: snapshot.updatedAt,
    };

    if (snapshot.version === undefined) {
      // Legacy unconditional save: bump the stored version in SQL.
      updateData.version = sql`${tableAny.version as never} + 1`;
      await this.db
        .update(this.table)
        .set(updateData)
        .where(eq(idColumn, snapshot.id));
      return;
    }

    if (snapshot.version === 0) {
      // Freshly-created snapshot saved directly without going through an
      // actor transition: keep the previous unconditional behaviour.
      updateData.version = 0;
      await this.db
        .update(this.table)
        .set(updateData)
        .where(eq(idColumn, snapshot.id));
      return;
    }

    const expectedVersion = snapshot.version - 1;
    updateData.version = snapshot.version;

    const versionColumn = tableAny.version as Parameters<typeof eq>[0];
    const query = this.db
      .update(this.table)
      .set(updateData)
      .where(
        and(
          eq(idColumn, snapshot.id),
          eq(versionColumn, expectedVersion),
        ) as never,
      ) as UpdateQuery;

    if (typeof query.returning === "function") {
      const rows = await query.returning({ id: tableAny.id });
      if (Array.isArray(rows) && rows.length === 0) {
        throw new ActorConflictError(snapshot.id, expectedVersion);
      }
      return;
    }

    // Drivers/mocks without RETURNING: the conditional WHERE still
    // prevents overwriting a newer row in the database; we just cannot
    // observe how many rows were affected from here.
    await query;
  }
}

export function createDrizzleAdapter<
  TContext,
  TStates extends string,
  TTable extends DrizzleTable,
>(
  config: DrizzleAdapterConfig<TTable>,
  validStates?: readonly string[],
): DrizzleAdapter<TContext, TStates, TTable> {
  const columnKeys = validateTableColumns(config.table);
  const contextKeys = columnKeys.filter(
    (key) => !(SYSTEM_FIELDS as readonly string[]).includes(key),
  );
  return new DrizzleAdapter<TContext, TStates, TTable>(
    config,
    contextKeys,
    validStates,
  );
}
