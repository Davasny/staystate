import type { SQLiteTableWithColumns } from "drizzle-orm/sqlite-core";
import type { BoundMachine, MachineDefinition } from "@/types.js";
import { BoundMachineImpl } from "../bound-machine.js";
import {
  createDrizzleAdapter,
  type DrizzleAdapterConfig,
  type ValidateContext,
  type ValidateSystemColumns,
} from "./core.js";

// ============================================================
// SQLite-specific withDrizzleSQLite
// ============================================================

/**
 * Binds a machine definition to a Drizzle SQLite table, creating a BoundMachine
 * that can create, load, and persist actors.
 *
 * The table must provide the system columns `id`, `state`, `errorMessage`,
 * `createdAt`, `updatedAt` and `version` (integer, default 0) alongside the
 * context columns; missing or mistyped system columns are rejected here
 * (also at compile time via `ValidateSystemColumns`). Creation is a single
 * atomic INSERT — only a duplicate id becomes `ActorAlreadyExistsError`,
 * unique context columns keep their original error — and saves are
 * compare-and-swap UPDATEs whose affected row is verified via `RETURNING`
 * (or a `run()` row count), so concurrent writers get
 * `ActorConflictError` instead of lost updates.
 *
 * @param machineDefinition - The machine definition created by machine()
 * @param config - Drizzle configuration with db instance and table
 * @returns A BoundMachine with createActor and getActor methods
 *
 * @example
 * ```ts
 * import { sqliteTable, text, integer } from "drizzle-orm/sqlite-core";
 * import { withDrizzleSQLite } from "machin/drizzle/sqlite";
 *
 * const subscriptionsTable = sqliteTable("subscriptions", {
 *   id: text("id").primaryKey(),
 *   state: text("state").notNull(),
 *   errorMessage: text("error_message").notNull(),
 *   createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
 *   updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
 *   version: integer("version").notNull().default(0),
 *   stripeCustomerId: text("stripe_customer_id"),
 * });
 *
 * const boundMachine = withDrizzleSQLite(subscriptionMachine, {
 *   db,
 *   table: subscriptionsTable,
 * });
 *
 * const actor = await boundMachine.createActor("sub_123", { stripeCustomerId: null });
 * ```
 */
export function withDrizzleSQLite<
  TContext,
  TStates extends string,
  TEvents extends string,
  TStateNodes,
  // biome-ignore lint/suspicious/noExplicitAny: SQLiteTableWithColumns requires generic parameter
  TTable extends SQLiteTableWithColumns<any>,
>(
  machineDefinition: MachineDefinition<TContext, TStates, TEvents, TStateNodes>,
  config: DrizzleAdapterConfig<TTable> &
    (ValidateContext<TContext, TTable> extends true
      ? ValidateSystemColumns<TTable> extends true
        ? unknown
        : {
            __error: "Table is missing required system columns (id, state, errorMessage, createdAt, updatedAt, version) or they have incompatible types";
          }
      : { __error: "Context type does not match table columns" }),
): BoundMachine<TContext, TStates, TEvents, TStateNodes> {
  const adapter = createDrizzleAdapter<TContext, TStates, TTable>(
    config as DrizzleAdapterConfig<TTable>,
    Object.keys(machineDefinition.config.states as Record<string, unknown>),
  );

  return new BoundMachineImpl(machineDefinition, adapter);
}
