# machin

<p align="center">
TypeScript state machines with built-in persistence.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/machin"><img alt="npm" src="https://img.shields.io/npm/v/machin?style=flat-square" /></a>
  <a href="https://github.com/Davasny/machin/actions/workflows/release.yml">
    <img alt="Build" src="https://img.shields.io/github/actions/workflow/status/Davasny/machin/release.yml?style=flat-square" />
  </a>
  <img alt="License" src="https://img.shields.io/npm/l/machin?style=flat-square" />
</p>

---

State machines are great for modeling complex workflows. But persisting them usually means gluing together a state machine library, a database layer, and custom sync logic.

machin handles both. Define your machine, pick a storage adapter, and your state transitions are automatically persisted. No manual saves.

## Features

- Awaitable by design
- Postgres, SQLite, and Redis adapters included
- Full TypeScript inference for states, events, context, and event payloads
- Optimistic concurrency: stale actors fail with `ActorConflictError` instead of overwriting newer state

## Installation

```bash
npm install machin
```

## Quick example

```typescript
import { integer, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { machine, type InferStates } from "machin";
import { withDrizzlePg } from "machin/drizzle/pg";

type Context = { customerId: string | null };

const orderMachine = machine<Context>().define({
  initial: "pending",
  states: {
    pending: { on: { confirm: { target: "processing" } } },
    processing: {
      entry: async (ctx, event: { customerId: string }) => {
        // Do async work here, then return the new context.
        return { customerId: event.customerId };
      },
      onSuccess: { target: "completed" },
      onError: { target: "failed" },
    },
    completed: {},
    failed: { on: { retry: { target: "processing" } } },
  },
});

// The table carries machin's system columns plus one column per context field.
const ordersTable = pgTable("orders", {
  id: text().primaryKey(),
  state: text().$type<InferStates<typeof orderMachine>>().notNull(),
  errorMessage: text().notNull(),
  createdAt: timestamp().notNull(),
  updatedAt: timestamp().notNull(),
  version: integer().notNull().default(0),
  customerId: text(), // Context.customerId
});

const boundMachine = withDrizzlePg(orderMachine, { db, table: ordersTable }); // db: your Drizzle instance

const actor = await boundMachine.createActor("order-123", { customerId: null });
actor.nextEvents; // ["confirm"] — available from "pending" for the current context
actor.can("confirm", { customerId: "customer-456" }); // true — same arguments as send()

// Actors are immutable: send() returns the next actor.
const nextActor = await actor.send("confirm", { customerId: "customer-456" });
nextActor.state; // "completed" — processing's entry ran, then onSuccess was followed automatically
nextActor.context; // { customerId: "customer-456" }
nextActor.errorMessage; // ""
```

## Checking events: `nextEvents` and `can`

- `actor.nextEvents` is the frozen, cached (per actor, evaluated lazily on first access) list of event names available from the current state for the current context. An event is included if any branch is unguarded (including a fallback), its context guard passes, it has a two-argument payload guard, or its context guard throws. An event is omitted only when every branch is a context-only guard that returns `false` for the current context. Payload guards are never called without a payload — they are listed as candidates, so use `can()` for the exact answer with a concrete payload.
- `actor.can(event, payload?)` takes exactly the same arguments as `send()` (a payload is required exactly when `send()` requires one) and synchronously evaluates guards against the current state and context, so it gives the exact answer for a concrete payload:

```typescript
if (actor.can("confirm", { customerId: "customer-456" })) {
  await actor.send("confirm", { customerId: "customer-456" });
}
```

Context filtering in practice (`start` is omitted while `ready` is `false`; `reset` is unguarded on the same state):

```typescript
const jobMachine = machine<{ ready: boolean }>().define({
  initial: "idle",
  states: {
    idle: {
      on: {
        start: { guard: (ctx) => ctx.ready, target: "running" },
        reset: { target: "idle" },
      },
    },
    running: {},
  },
});

actor.nextEvents; // ["reset"] when ready is false; ["start", "reset"] when true
```

Caveat: payload-guard detection uses `Function.length`, which stops counting at the first default or rest parameter — `(ctx, payload = {}) => …` and `(ctx, ...rest) => …` are treated as context-only and evaluated with `undefined`/the default, so they may be wrongly omitted. Declare a plain second parameter (`(ctx, payload) => …`) to get candidate treatment in `nextEvents`; `can()` remains exact either way.

A guard that throws propagates out of `can()` and `send()` unchanged (never treated as an entry failure), but remains a candidate in `nextEvents` instead of throwing from that listing.

## Guards and payloads

Guard payloads are not inferred from the target state — annotate the payload parameter explicitly. An unannotated payload is `unknown`, so reading properties from it is a compile error. The annotation must accept every payload this transition may deliver to the guard: when a target entry requires a payload, that entry payload is what `send()`/`can()` require; when no target entry does, a concrete guard annotation supplies the payload type.

```typescript
type PaymentContext = {
  attempts: number;
  paymentStatus: "pending" | "authorized" | "requires_manual_review";
};

const paymentMachine = machine<PaymentContext>().define({
  initial: "awaiting_payment",
  states: {
    awaiting_payment: {
      on: {
        charge: [
          {
            guard: (ctx, payload: { amount: number }) =>
              ctx.attempts < 3 && payload.amount > 0,
            target: "charging_card",
          },
          { target: "payment_failed" },
        ],
      },
    },
    charging_card: {
      entry: async (ctx, event: { amount: number }) => ({
        attempts: ctx.attempts + 1,
        paymentStatus:
          event.amount <= 1000 ? "authorized" : "requires_manual_review",
      }),
      // onSuccess guards take only the context, evaluated after entry returns.
      onSuccess: [
        { guard: (ctx) => ctx.paymentStatus === "authorized", target: "paid" },
        { target: "awaiting_manual_review" },
      ],
      onError: { target: "payment_failed" },
    },
    awaiting_manual_review: {},
    paid: {},
    payment_failed: {},
  },
});
```

## Entries, automatic chains, and write-ahead saves

- Before an entry runs, machin persists the entering state with the next snapshot version (a *write-ahead* save). The entry then runs, and its `onSuccess`/`onError` target is followed automatically within the same `send()` (or `createActor()` for the initial state) — including that target's entry, and so on.
- The initial state's entry runs at `createActor()` time; loading an actor with `getActor()` never replays an entry.
- Initial entries and automatically chained entries (`onSuccess`/`onError` targets) receive **no payload** — the type system rejects definitions where such an entry requires one. Only the first entry reached by an explicit `send()` receives that event's payload.
- Keep automatic chains acyclic: a state entered automatically (initially or via `onSuccess`/`onError`) must not be re-entered automatically within the same chain — the first repeat is rejected before its save or entry runs again. Use an explicit event for another pass through a state.
- Guards, entries, `onActorError`, and `actor.context` receive clones of plain context/payload values, so mutating them cannot corrupt stored state. Class instances and functions are passed by reference instead of cloned — keep context as plain data (see also the Redis JSON restrictions below).

### Recovering from an interrupted entry

If the process dies while an entry is running, the write-ahead save has already persisted the entering state with the pre-entry context, and the actor rests there. Reloading does not re-run the entry. Seeing an actor in the entering state (e.g. `processing`) alone does **not** prove a crash: the entry may still be running elsewhere, or its external work may already have succeeded (e.g. a payment taken) before the interruption. Before replaying, reconcile with the external system — check its result or your idempotency record for this actor — and only re-run when the work is not done and is safe to repeat. Entries with external side effects should be idempotent; a blind `restart` can double-charge.

Recover, when safe, by sending an explicit event defined on the entering state, e.g. one that re-enters it:

```typescript
// On the entering state (e.g. "processing" in the quick example), add:
on: { restart: { target: "processing" } }

// Reload, reconcile first (see above), then recover explicitly:
const actor = await boundMachine.getActor("order-123");
if (actor?.state === "processing") {
  await actor.send("restart", { customerId: "customer-456" }); // re-runs the entry
}
```

## Concurrency: `ActorConflictError`

Built-in adapters save with an atomic compare-and-swap on the snapshot `version` (starting at `0`, incremented by 1 on every save). If two actor copies were loaded from the same version, only the first writer wins; the other's `send()` rejects with `ActorConflictError` — at the write-ahead save, before its entry runs, when the target has an entry. A conflict can also surface at the final save, after the entry already ran (another writer loaded after the write-ahead save and advanced the actor in between): the entry's external side effects may already have happened, so reconcile before deciding what to do next.

machin never retries for you, and blindly retrying the same `send()` on the same stale actor will just conflict again. Reload the actor, inspect its current state and context, and then send explicitly if the event is still valid:

```typescript
import { ActorConflictError } from "machin";

try {
  await actor.send("confirm", { customerId: "customer-456" });
} catch (error) {
  if (error instanceof ActorConflictError) {
    const fresh = await boundMachine.getActor("order-123");
    // Decide based on `fresh` — do not re-send on the stale actor.
  } else {
    throw error;
  }
}
```

Custom adapters only get this protection if they compare-and-swap on `version` and throw `ActorConflictError` for stale writes; adapters that ignore `version` keep working but can overwrite newer state.

## Error handling

When an `entry` throws, `onActorError` fires once with `{ id, state, error, context }` (the pre-entry context; its exceptions and async rejections are ignored and never break the transition). Then guarded `onError` branches — which receive the pre-entry context and the thrown error — pick the failure state (targets shown are states of your machine):

```typescript
onError: [
  {
    guard: (_ctx, error) => error instanceof RetryablePaymentError,
    target: "retryable_failure",
  },
  { target: "fatal_failure" },
]
```

- `onError` only chooses the target state. It does **not** update the context: the persisted context remains the pre-entry context, and the failure is recorded in `actor.errorMessage` (the thrown error's message, or `String(error)` for non-`Error` values; `""` when there is no current error) — the same regardless of which branch matches.
- `errorMessage` is cleared after a successful entry and preserved by transitions that enter a state without an entry. Explicit recovery events (e.g. `retry` in the quick example) start a new chain; note `retry` there requires a payload because its target's entry does.
- If no `onError` branch matches (or none is defined), the original error propagates to the caller of `send()`/`createActor()` and the actor rests in the entering state, for explicit recovery as described above.
- Exceptions thrown by `onSuccess`/`onError` *guards* propagate as themselves; they are not entry failures and do not trigger `onActorError`/`onError`.

## Storage adapters

### Postgres

```typescript
import { withDrizzlePg } from "machin/drizzle/pg";

const boundMachine = withDrizzlePg(orderMachine, { db, table: ordersTable });
```

### SQLite

```typescript
import { withDrizzleSQLite } from "machin/drizzle/sqlite";

const boundMachine = withDrizzleSQLite(orderMachine, { db, table: sqliteOrdersTable }); // your SQLite table
```

### Redis

```typescript
import { createClient } from "redis";
import { withRedis } from "machin/redis";

const client = await createClient({ url: "redis://localhost:6379" }).connect();
const boundMachine = withRedis(orderMachine, { client });
```

Writes require an atomic client — there is no non-atomic fallback:

- **Redis:** use the official `redis` client (`createClient().connect()`). Creation is a single atomic `SET key value NX` (create-if-absent). Each save duplicates the client onto an isolated connection and runs an optimistic-locking `WATCH` → version check → `MULTI`/`EXEC` compare-and-swap there — the shared connection never carries `WATCH` state — so a stale writer gets `ActorConflictError` instead of overwriting newer state. The client must therefore support `set(..., { NX: true })` and `duplicate()` (whose duplicate supports `watch()`/`multi()`/`connect()`/`close()`); a get/set-only client can load snapshots, but writes reject with `AdapterConfigError` before anything is written. There is no non-atomic fallback.
- **Drizzle:** saves must verify the affected row, via `returning()` or a `run()` result reporting `changes`/`rowsAffected`/`rowCount`. A driver/build reporting neither refuses the save with `AdapterConfigError` before the update (and before any entry) runs.

## Table schema

A Drizzle table needs machin's system columns — `id` (text/uuid, primary key), `state` (text), `errorMessage` (text, required; `""` means no current error), `createdAt`/`updatedAt` (timestamps), and `version` (integer, `NOT NULL DEFAULT 0`) — plus one column for each context field, named after the context property (or mapped explicitly). Context fields must not reuse system column names. Missing or mistyped system columns are rejected at bind time (`AdapterConfigError`).

Context is persisted data, so keep it plain: values must fit their columns' types in Drizzle, and in Redis the context must be JSON-safe — the adapter rejects functions, `undefined`, symbols, bigints, non-finite numbers, cycles, `Date`s, and class instances instead of silently corrupting them. Serialize such values yourself before storing them in context.

## Type inference utilities

```typescript
import { machine, InferStates, InferEvents, InferContext } from "machin";

const myMachine = machine<{ count: number }>().define({
  initial: "idle",
  states: {
    idle: { on: { start: { target: "running" } } },
    running: { on: { stop: { target: "idle" } } },
  },
});

type States = InferStates<typeof myMachine>;   // "idle" | "running"
type Events = InferEvents<typeof myMachine>;   // "start" | "stop"
type Context = InferContext<typeof myMachine>; // { count: number }
```

`InferStates` is handy for typing a table's `state` column, as in the quick example — adding a state to the machine then surfaces type errors wherever the column is used out of sync.

### Migrating to 2.0.0

**Drizzle tables** gain two required system columns. For an existing Postgres table (adapt the `errorMessage` column name to your mapping, e.g. `error_message`):

```sql
ALTER TABLE orders ADD COLUMN errorMessage text;
UPDATE orders SET errorMessage = '' WHERE errorMessage IS NULL;
ALTER TABLE orders ALTER COLUMN errorMessage SET NOT NULL;
ALTER TABLE orders ADD COLUMN version integer NOT NULL DEFAULT 0;
```

Existing rows carry `version` 0 and are upgraded on their next save. In the Drizzle schema, declare them as `errorMessage: text().notNull()` and `version: integer().notNull().default(0)`.

**Redis** needs no data migration: snapshots written before `errorMessage`/`version` existed load with `""`/`0` and are upgraded on their next save. The client must support `SET … NX` and `duplicate()` for writes (see Storage adapters).

## License

MIT
