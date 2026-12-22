import type { PgTable } from "drizzle-orm/pg-core";
import type { BoundMachine, MachineDefinition } from "@/types";
import { BoundMachineImpl } from "../bound-machine.js";
import {
  createDrizzleAdapter,
  type DrizzleAdapterConfig,
  type ValidateContext,
  type ValidateSystemColumns,
} from "./core";

// ============================================================
// PostgreSQL-specific withDrizzlePg
// ============================================================

/**
 * Binds a machine definition to a Drizzle PostgreSQL table, creating a BoundMachine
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
 * import { integer, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
 * import { withDrizzlePg } from "machin/drizzle/pg";
 *
 * const subscriptionsTable = pgTable("subscriptions", {
 *   id: uuid().primaryKey(),
 *   state: text().notNull(),
 *   errorMessage: text().notNull(),
 *   createdAt: timestamp().notNull(),
 *   updatedAt: timestamp().notNull(),
 *   version: integer().notNull().default(0),
 *   stripeCustomerId: text(),
 * });
 *
 * const boundMachine = withDrizzlePg(subscriptionMachine, {
 *   db,
 *   table: subscriptionsTable,
 * });
 *
 * const actor = await boundMachine.createActor("sub_123", { stripeCustomerId: null });
 * ```
 */
export function withDrizzlePg<
  TContext,
  TStates extends string,
  TEvents extends string,
  TStateNodes,
  TTable extends PgTable,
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
