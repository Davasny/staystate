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

// Backstop for long chains through distinct states; repeats are rejected
// earlier in `executeChain`.
const MAX_ENTRY_CHAIN_STEPS = 100;

/**
 * Deep-clone plain data so guards/entries/observers/callers cannot mutate
 * each other's context; non-plain values pass by reference. Preserves
 * cycles/shared refs and defines `__proto__` as an own property.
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

// Own-property lookup only: inherited members are not configured entries.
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
 * First matching branch. Guards receive clones; guard exceptions propagate
 * unchanged (never treated as entry failures).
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
 * A guard declaring a 2nd parameter needs a concrete payload, so it is never
 * called without one. `Function.length` is a heuristic (see `getNextEvents`).
 */
function isPayloadDependentGuard(guard: unknown): boolean {
  return typeof guard === "function" && guard.length > 1;
}

/**
 * Candidate events for the current state/context: unguarded branches,
 * matching context-only guards, payload guards (never called here), and
 * throwing context-only guards (kept; `can()` still propagates). All-false
 * context-only branches and empty names are omitted; result is frozen.
 * Tradeoff: `Function.length` stops at the first default/rest parameter,
 * so `(ctx, payload = ...)` / `(ctx, ...rest)` are evaluated context-only
 * with `undefined` and may be omitted though `can(event, payload)` passes.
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
 * Runs the initial entry (then chains) for a fresh actor; exported for
 * custom adapters (built-in bound machines call it from `createActor`).
 * On unhandled entry failure it rejects, leaving the snapshot in the
 * initial state for manual recovery via that state's events.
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
    // `nextEvents` is lazy: construction must not call guards.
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

    // Own keys only ("toString" is unhandled unless configured). Guard
    // exceptions propagate before anything is persisted.
    const transition = getOwn<
      EventTransitionDefinition<TContext, string, unknown>
    >(on, event as string);
    const targetTransition = resolveTransition(
      transition,
      this.snapshot.context,
      payload,
    );
    if (!targetTransition) {
      // Unhandled event = no-op; use `can()` to check beforehand.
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
   * Runs an entry chain. The first entry gets `payload`; chained entries
   * get `undefined`. Each entering state is saved (next version) before
   * its entry runs: CAS adapters reject stale actors there, and an
   * interrupted entry leaves the entering state persisted for manual
   * recovery. Entry failures go through `onError`/`onActorError`;
   * `onSuccess`/`onError` guard exceptions propagate instead. An entry
   * state may repeat only via a later explicit `send`, never within a chain.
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

      // Reject a repeated automatic entry before re-running save/entry.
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

      // Write-ahead save before entry: CAS gate against stale actors.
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
          // Awaited: async observer rejections are isolated too.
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

      // Void entries keep mutations to their isolated copy.
      context = cloneValue(result === undefined ? entryContext : result);
      errorMessage = "";

      // Outside the entry try/catch: guard throws never trigger onError.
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
