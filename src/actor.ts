import { InvalidSnapshotError, MachineDefinitionError } from "./errors.js";
import type {
  Actor as ActorInterface,
  ActorSendArgs,
  Adapter,
  ErrorTransitionDefinition,
  EventTransitionDefinition,
  MachineDefinition,
  Snapshot,
  SuccessTransitionDefinition,
  TransitionBranch,
} from "./types.js";

type RuntimeStateConfig<TContext> = {
  on?: Record<string, EventTransitionDefinition<TContext, string, unknown>>;
  entry?: (ctx: TContext, event: unknown) => TContext | Promise<TContext>;
  onSuccess?: SuccessTransitionDefinition<TContext, string>;
  onError?: ErrorTransitionDefinition<TContext, string>;
};

/**
 * Maximum number of entry executions chained inside a single `send` (or a
 * single initial-entry run at creation). Chained entries are how
 * `onSuccess`/`onError` targets continue executing. A repeated entry state
 * is rejected earlier (see `executeChain`); this cap remains as the backstop
 * for very long chains through distinct states.
 */
const MAX_ENTRY_CHAIN_STEPS = 100;

/**
 * Deep-clone plain data (plain objects, arrays, Dates, Maps, Sets) so that
 * guards, entries, observers, and callers holding an actor cannot mutate
 * each other's context. Non-plain values (class instances, functions) are
 * passed by reference — persisted contexts are plain data by construction.
 *
 * Cycles and shared references are preserved within one clone (via `seen`)
 * instead of recursing forever, and keys such as `__proto__` are defined as
 * own data properties so cloning cannot corrupt the clone's prototype.
 */
function cloneValue<T>(
  value: T,
  seen: WeakMap<object, unknown> = new WeakMap(),
): T {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (seen.has(value)) {
    return seen.get(value) as T;
  }
  if (value instanceof Date) {
    const cloned = new Date(value.getTime());
    seen.set(value, cloned);
    return cloned as T;
  }
  if (Array.isArray(value)) {
    const cloned: unknown[] = new Array(value.length);
    seen.set(value, cloned);
    for (let index = 0; index < value.length; index += 1) {
      if (index in value) {
        cloned[index] = cloneValue(value[index], seen);
      }
    }
    return cloned as T;
  }
  if (value instanceof Map) {
    const cloned = new Map<unknown, unknown>();
    seen.set(value, cloned);
    for (const [key, entryValue] of value.entries()) {
      cloned.set(cloneValue(key, seen), cloneValue(entryValue, seen));
    }
    return cloned as T;
  }
  if (value instanceof Set) {
    const cloned = new Set<unknown>();
    seen.set(value, cloned);
    for (const item of value.values()) {
      cloned.add(cloneValue(item, seen));
    }
    return cloned as T;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype === Object.prototype || prototype === null) {
    const cloned: Record<string, unknown> = Object.create(prototype);
    seen.set(value, cloned);
    for (const [key, entryValue] of Object.entries(
      value as Record<string, unknown>,
    )) {
      Object.defineProperty(cloned, key, {
        value: cloneValue(entryValue, seen),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return cloned as T;
  }
  return value;
}

/**
 * Own-property lookup for configured states/events. Inherited members
 * (`toString`, `constructor`, …) are not configured entries, so an event
 * that is merely inherited is unhandled rather than a transition.
 */
function getOwn<T>(record: object | undefined, key: string): T | undefined {
  if (!record || !Object.hasOwn(record, key)) {
    return undefined;
  }
  return (record as Record<string, T>)[key];
}

function normalizeTransition<TContext, TPayload = undefined, TError = never>(
  transition:
    | { target: string }
    | readonly TransitionBranch<TContext, string, TPayload, TError>[]
    | undefined,
): readonly TransitionBranch<TContext, string, TPayload, TError>[] {
  if (!transition) {
    return [];
  }

  return Array.isArray(transition)
    ? transition
    : [transition as TransitionBranch<TContext, string, TPayload, TError>];
}

function callGuard(guard: unknown, context: unknown, value: unknown): boolean {
  const fn = guard as (ctx: unknown, value: unknown) => boolean;
  return Boolean(fn(cloneValue(context), cloneValue(value)));
}

/**
 * Resolve the first matching branch. Guards receive clones, so a guard that
 * mutates its arguments cannot corrupt the working context.
 *
 * Guard exceptions propagate to the caller unchanged: a throwing guard is
 * never treated as an entry failure.
 */
function resolveTransition<TContext, TPayload = undefined, TError = never>(
  transition:
    | { target: string }
    | readonly TransitionBranch<TContext, string, TPayload, TError>[]
    | undefined,
  ctx: TContext,
  value?: TPayload | TError,
): TransitionBranch<TContext, string, TPayload, TError> | undefined {
  for (const branch of normalizeTransition(transition)) {
    if (!branch.guard) {
      return branch;
    }

    if (callGuard(branch.guard, ctx, value)) {
      return branch;
    }
  }

  return undefined;
}

/**
 * A guard declaring a second parameter needs a concrete payload, so it must
 * never be called without one here. `Function.length` counts only the
 * parameters before the first default or rest parameter, which makes it a
 * heuristic, not a proof: see `getNextEvents`.
 */
function isPayloadDependentGuard(guard: unknown): boolean {
  return typeof guard === "function" && guard.length > 1;
}

/**
 * `nextEvents` — events available from the current state/context, as
 * candidates. An event is listed when a branch is unguarded, a context-only
 * guard (`guard.length <= 1`) matches the current context, is a payload
 * guard (`guard.length > 1`, kept without ever calling it — `can()` with a
 * payload decides), or a context-only guard throws (kept as a candidate
 * instead of throwing from this listing; `can()` still propagates). An
 * event whose branches are all context-only guards returning false is
 * omitted. Empty event names are omitted. Evaluation is lazy (see the
 * `nextEvents` getter), each guard gets a cloned context, and the result
 * is frozen.
 *
 * Tradeoff: `Function.length` stops at the first default/rest parameter,
 * so `(ctx, payload = {...}) => ...` and `(ctx, ...rest) => ...` report
 * length 1 and are evaluated as context-only with `undefined` (a default
 * applies). If that default does not match, such an event is omitted even
 * though `can(event, payload)` could pass; distinguishing them from a
 * truly context-only `(ctx) => ...` guard would require parsing function
 * source. Declaring the payload parameter without a default gives
 * candidate treatment.
 */
function getNextEvents<TContext, TEvents extends string>(
  states: Record<string, RuntimeStateConfig<TContext>>,
  currentState: string,
  context: TContext,
): TEvents[] {
  const currentStateConfig = getOwn<RuntimeStateConfig<TContext>>(
    states,
    currentState,
  );

  if (!currentStateConfig?.on) {
    return Object.freeze([]) as unknown as TEvents[];
  }

  const nextEvents: TEvents[] = [];

  for (const event of Object.keys(currentStateConfig.on)) {
    if (event.length === 0) {
      continue;
    }

    const transition = getOwn<
      EventTransitionDefinition<TContext, string, unknown>
    >(currentStateConfig.on, event);

    const isAvailable = normalizeTransition(transition).some((branch) => {
      if (!branch.guard) {
        return true;
      }

      if (isPayloadDependentGuard(branch.guard)) {
        return true;
      }

      try {
        return callGuard(branch.guard, context, undefined);
      } catch {
        return true;
      }
    });

    if (isAvailable) {
      nextEvents.push(event as TEvents);
    }
  }

  return Object.freeze(nextEvents) as unknown as TEvents[];
}

/**
 * Creates an Actor instance from a snapshot
 */
export function createActorFromSnapshot<
  TContext,
  TStates extends string,
  TEvents extends string,
  TStateNodes,
>(
  snapshot: Snapshot<TContext, TStates>,
  machineDefinition: MachineDefinition<TContext, TStates, TEvents, TStateNodes>,
  adapter: Adapter<TContext, TStates>,
): ActorInterface<TContext, TStates, TEvents, TStateNodes> {
  return new ActorImpl(snapshot, machineDefinition, adapter);
}

/**
 * Runs the initial state's entry (if any) for a freshly created actor.
 * Built-in bound machines call this from `createActor`; it is exported for
 * custom adapters that want the same behaviour. Initial entries run
 * without a payload, then chain through `onSuccess`/`onError` like any
 * other entry. If the entry fails without a matching `onError`, this
 * rejects and the persisted snapshot remains in the initial entry state —
 * recover with an explicit event defined on that state, never by replaying
 * creation automatically.
 */
export async function runInitialEntry<
  TContext,
  TStates extends string,
  TEvents extends string,
  TStateNodes,
>(
  actor: ActorInterface<TContext, TStates, TEvents, TStateNodes>,
): Promise<ActorInterface<TContext, TStates, TEvents, TStateNodes>> {
  if (actor instanceof ActorImpl) {
    return actor.runInitialEntry();
  }
  return actor;
}

class ActorImpl<
  TContext,
  TStates extends string,
  TEvents extends string,
  TStateNodes,
> implements ActorInterface<TContext, TStates, TEvents, TStateNodes>
{
  readonly id: string;
  readonly state: TStates;

  private nextEventsCache: TEvents[] | undefined;
  private readonly snapshot: Snapshot<TContext, TStates>;
  private readonly machineDefinition: MachineDefinition<
    TContext,
    TStates,
    TEvents,
    TStateNodes
  >;
  private readonly adapter: Adapter<TContext, TStates>;

  constructor(
    snapshot: Snapshot<TContext, TStates>,
    machineDefinition: MachineDefinition<
      TContext,
      TStates,
      TEvents,
      TStateNodes
    >,
    adapter: Adapter<TContext, TStates>,
  ) {
    const states = machineDefinition.config.states as Record<string, unknown>;
    if (
      !snapshot ||
      typeof snapshot !== "object" ||
      typeof snapshot.state !== "string" ||
      !Object.hasOwn(states, snapshot.state)
    ) {
      throw new InvalidSnapshotError(
        `Snapshot for actor "${String(snapshot?.id)}" has unknown state "${String(snapshot?.state)}"`,
      );
    }

    this.snapshot = {
      ...snapshot,
      errorMessage: snapshot.errorMessage ?? "",
      context: cloneValue(snapshot.context),
      createdAt: cloneValue(snapshot.createdAt),
      updatedAt: cloneValue(snapshot.updatedAt),
    };
    this.machineDefinition = machineDefinition;
    this.adapter = adapter;

    this.id = snapshot.id;
    this.state = snapshot.state;
    // No `nextEvents` work here: guards are evaluated lazily on first
    // access, so hydration/construction never calls a guard (and never
    // throws because of one).
  }

  private get states(): Record<string, RuntimeStateConfig<TContext>> {
    return this.machineDefinition.config.states as Record<
      string,
      RuntimeStateConfig<TContext>
    >;
  }

  get context(): TContext {
    return cloneValue(this.snapshot.context);
  }

  get nextEvents(): TEvents[] {
    this.nextEventsCache ??= getNextEvents<TContext, TEvents>(
      this.states,
      this.state,
      this.snapshot.context,
    );
    return this.nextEventsCache;
  }

  get errorMessage(): string {
    return this.snapshot.errorMessage ?? "";
  }

  can = <E extends TEvents>(
    ...args: ActorSendArgs<TStateNodes, E & string>
  ): boolean => {
    const [event, payload] = args as [E, unknown];
    const on = getOwn<RuntimeStateConfig<TContext>>(
      this.states,
      this.state,
    )?.on;
    const transition = getOwn<
      EventTransitionDefinition<TContext, string, unknown>
    >(on, event as string);
    if (!transition) {
      return false;
    }

    return (
      resolveTransition(transition, this.snapshot.context, payload) !==
      undefined
    );
  };

  send = async <E extends TEvents>(
    ...args: ActorSendArgs<TStateNodes, E & string>
  ): Promise<ActorInterface<TContext, TStates, TEvents, TStateNodes>> => {
    const [event, payload] = args as unknown as [E, unknown];
    const on = getOwn<RuntimeStateConfig<TContext>>(
      this.states,
      this.state,
    )?.on;

    // Check if event is handled in current state (own keys only, so an
    // inherited event name such as "toString" is unhandled). Guard
    // exceptions propagate: they are not entry failures and nothing is
    // persisted yet.
    const transition = getOwn<
      EventTransitionDefinition<TContext, string, unknown>
    >(on, event as string);
    const targetTransition = resolveTransition(
      transition,
      this.snapshot.context,
      payload,
    );
    if (!targetTransition) {
      // Unhandled event = no-op, return same actor. Use `can()` to check
      // beforehand when a silent no-op would hide a bug.
      return this;
    }

    return this.executeChain(targetTransition.target, payload);
  };

  async runInitialEntry(): Promise<
    ActorInterface<TContext, TStates, TEvents, TStateNodes>
  > {
    if (!getOwn<RuntimeStateConfig<TContext>>(this.states, this.state)?.entry) {
      return this;
    }

    return this.executeChain(this.state, undefined);
  }

  /**
   * Execute an entry chain starting at `target`.
   *
   * The first entry receives `payload`; every chained entry (reached via
   * `onSuccess`/`onError`) receives `undefined` — the type system rejects
   * chained targets whose entry requires a payload. Before each entry runs,
   * the entering state is persisted with the next snapshot version
   * (write-ahead): built-in adapters compare-and-swap on that version, so a
   * stale actor fails with `ActorConflictError` before any entry side
   * effect runs, and an interrupted entry leaves the entering state
   * persisted for explicit recovery via events defined on that state.
   *
   * Entry failures are handled by `onError` (firing `onActorError` once);
   * exceptions from `onSuccess` guards are separate and propagate without
   * triggering `onError`/`onActorError`. If no `onSuccess` branch matches,
   * the actor rests in the entry state (its entry has run exactly once).
   *
   * Automatic chaining (`onSuccess`/`onError`) may enter each entry state
   * at most once per chain: the first repeat is rejected before its
   * write-ahead save or entry runs again, so a looping configuration
   * cannot repeat side effects (e.g. a payment) up to the step cap. An
   * explicit event in a later `send` starts a fresh chain, so explicit
   * self-transitions still re-run the entry once per `send`.
   */
  private async executeChain(
    target: string,
    payload: unknown,
  ): Promise<ActorInterface<TContext, TStates, TEvents, TStateNodes>> {
    let version = this.snapshot.version ?? 0;
    let context = cloneValue(this.snapshot.context);
    let errorMessage = this.snapshot.errorMessage ?? "";
    let currentTarget = target;
    let currentPayload = cloneValue(payload);
    let entrySteps = 0;
    const visitedEntryStates = new Set<string>();

    for (;;) {
      const targetConfig = getOwn<RuntimeStateConfig<TContext>>(
        this.states,
        currentTarget,
      );
      if (!targetConfig) {
        throw new MachineDefinitionError(
          `Transition targets unknown state "${currentTarget}"`,
        );
      }

      if (!targetConfig.entry) {
        break;
      }

      // Reject the first repeated automatic entry before repeating its
      // write-ahead save or entry side effects.
      if (visitedEntryStates.has(currentTarget)) {
        throw new MachineDefinitionError(
          `Entry chain repeated state "${currentTarget}" without an external event; refusing to repeat its save and entry`,
        );
      }
      visitedEntryStates.add(currentTarget);

      entrySteps += 1;
      if (entrySteps > MAX_ENTRY_CHAIN_STEPS) {
        throw new MachineDefinitionError(
          `Entry chain exceeded ${MAX_ENTRY_CHAIN_STEPS} steps while entering state "${currentTarget}": possible entry cycle without an external event`,
        );
      }

      // Persist the entering state before running the entry. This is the
      // optimistic-concurrency gate: with a version-aware adapter, a stale
      // actor conflicts here, before the entry's side effects can run twice.
      version += 1;
      await this.adapter.save({
        id: this.id,
        state: currentTarget as TStates,
        errorMessage: "",
        context: cloneValue(context),
        createdAt: cloneValue(this.snapshot.createdAt),
        updatedAt: new Date(),
        version,
      });

      const entryContext = cloneValue(context);
      let result: TContext | undefined;
      try {
        result = await targetConfig.entry(
          entryContext,
          cloneValue(currentPayload),
        );
      } catch (error) {
        try {
          // Awaited so async rejections are isolated too: observability
          // hooks must not break state transitions.
          await this.machineDefinition.config.onActorError?.({
            id: this.id,
            state: currentTarget as TStates,
            error,
            context: cloneValue(context),
          });
        } catch {
          // Swallowed on purpose (see above).
        }

        if (!targetConfig.onError) {
          throw error;
        }
        // Guard exceptions here propagate as themselves, not as entry errors.
        const errorTransition = resolveTransition(
          targetConfig.onError,
          context,
          error,
        );
        if (!errorTransition) {
          throw error;
        }

        errorMessage = getErrorMessage(error);
        currentTarget = errorTransition.target;
        currentPayload = undefined;
        continue;
      }

      // Entry succeeded. An entry returning `undefined` (void entries)
      // keeps the context it was given, including any mutations it made to
      // its isolated copy; a returned context is cloned before use.
      context = cloneValue(result === undefined ? entryContext : result);
      errorMessage = "";

      // onSuccess guard exceptions propagate from here — they are outside
      // the entry try/catch above, so they never trigger onError.
      const successTransition = targetConfig.onSuccess
        ? resolveTransition(targetConfig.onSuccess, context, undefined)
        : undefined;
      if (!successTransition) {
        break;
      }

      currentTarget = successTransition.target;
      currentPayload = undefined;
    }

    version += 1;
    const newSnapshot: Snapshot<TContext, TStates> = {
      id: this.id,
      state: currentTarget as TStates,
      errorMessage,
      context: cloneValue(context),
      createdAt: cloneValue(this.snapshot.createdAt),
      updatedAt: new Date(),
      version,
    };

    await this.adapter.save(newSnapshot);

    return new ActorImpl(newSnapshot, this.machineDefinition, this.adapter);
  }
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
