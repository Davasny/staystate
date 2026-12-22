// ============================================================
// Type Utilities for Entry Return Validation
// ============================================================

/**
 * Check if T's keys exactly match U's keys.
 * Returns true if both types have identical key sets.
 */
type SameKeys<T, U> = keyof T extends keyof U
  ? keyof U extends keyof T
    ? true
    : false
  : false;

/**
 * Check if T is assignable to U.
 * Special case: never return type (throwing functions) is always valid.
 */
type IsAssignable<T, U> = [T] extends [never]
  ? true
  : [T] extends [U]
    ? true
    : false;

/**
 * Valid entry return: keys must match exactly AND values must be assignable.
 * This allows narrower value types (e.g., string → string | undefined)
 * while catching typos and extra keys.
 * Special case: never return type (throwing functions) is always valid.
 */
type IsValidEntryReturn<TReturn, TContext> = [TReturn] extends [never]
  ? true
  : SameKeys<TReturn, TContext> extends true
    ? IsAssignable<TReturn, TContext>
    : false;

/**
 * Extracts return type from an entry function (unwraps Promise)
 */
type ExtractEntryReturn<TNode> = TNode extends {
  // biome-ignore lint/suspicious/noExplicitAny: Need any to match any entry function signature
  entry: (...args: any[]) => infer R;
}
  ? Awaited<R>
  : never;

/**
 * Finds state names where entry return type doesn't match context.
 * Returns never if all entries are valid, otherwise returns the invalid state name.
 * Validates that return type has same keys as context and values are assignable.
 */
type HasInvalidEntry<TContext, TStates> = {
  // biome-ignore lint/suspicious/noExplicitAny: Need any to match any entry function signature
  [K in keyof TStates]: TStates[K] extends { entry: (...args: any[]) => any }
    ? IsValidEntryReturn<ExtractEntryReturn<TStates[K]>, TContext> extends true
      ? never
      : K
    : never;
}[keyof TStates];

type InvalidSuccessTarget<TStateNodes> = {
  [K in keyof TStateNodes]: TStateNodes[K] extends {
    onSuccess: infer TTransition;
  }
    ? Exclude<
        ExtractTargets<TTransition>,
        keyof TStateNodes & string
      > extends never
      ? never
      : K
    : never;
}[keyof TStateNodes];

type InvalidErrorTarget<TStateNodes> = {
  [K in keyof TStateNodes]: TStateNodes[K] extends {
    onError: infer TTransition;
  }
    ? Exclude<
        ExtractTargets<TTransition>,
        keyof TStateNodes & string
      > extends never
      ? never
      : K
    : never;
}[keyof TStateNodes];

type InvalidEventTarget<TStateNodes> = {
  [K in keyof TStateNodes]: TStateNodes[K] extends { on?: infer TOn }
    ? TOn extends Record<string, unknown>
      ? {
          [E in keyof TOn]: Exclude<
            ExtractTargets<TOn[E]>,
            keyof TStateNodes & string
          > extends never
            ? never
            : K;
        }[keyof TOn]
      : never
    : never;
}[keyof TStateNodes];

/**
 * Union of the entry payloads required by every branch of one transition
 * (`undefined` from plain or payload-free targets stripped).
 */
type EntryPayloadUnionForTransition<TStateNodes, TTransition> =
  ExtractTargets<TTransition> extends infer TTarget
    ? TTarget extends keyof TStateNodes & string
      ? Exclude<ExtractEntryPayload<TStateNodes[TTarget]>, undefined>
      : never
    : never;

/**
 * One branch is invalid when it annotates a concrete guard payload that
 * the transition's whole entry-payload union is not assignable to. The
 * same payload is passed to every guard evaluated for the event and then
 * to the selected branch's entry, so a guard on one branch may receive
 * payloads intended for other branches: its annotation must accept all
 * of them. Annotating the full union (discriminant idiom) passes. When
 * no branch target requires an entry payload, and for unannotated
 * (`unknown`) guard payloads, any guard annotation is acceptable.
 */
type GuardBranchIsInvalid<TBranch, TEntryPayloadUnion> = TBranch extends unknown
  ? ExtractGuardPayload<TBranch> extends infer TGuardPayload
    ? [TGuardPayload] extends [undefined]
      ? false
      : [TEntryPayloadUnion] extends [never]
        ? false
        : [TEntryPayloadUnion] extends [TGuardPayload]
          ? false
          : true
    : false
  : false;

type TransitionHasInvalidGuard<TStateNodes, TTransition> =
  EntryPayloadUnionForTransition<
    TStateNodes,
    TTransition
  > extends infer TEntryUnion
    ? TTransition extends readonly (infer TBranch)[]
      ? true extends GuardBranchIsInvalid<TBranch, TEntryUnion>
        ? true
        : false
      : GuardBranchIsInvalid<TTransition, TEntryUnion>
    : false;

type InvalidGuardPayload<TStateNodes> = {
  [K in keyof TStateNodes]: TStateNodes[K] extends { on?: infer TOn }
    ? TOn extends Record<string, unknown>
      ? {
          [E in keyof TOn]: TransitionHasInvalidGuard<
            TStateNodes,
            TOn[E]
          > extends true
            ? K
            : never;
        }[keyof TOn]
      : never
    : never;
}[keyof TStateNodes];

/**
 * Chained entries (an `onSuccess`/`onError` target with an `entry`) run
 * without a payload, so their entry must accept `undefined` as payload.
 */
type InvalidChainedEntryTarget<
  TStateNodes,
  TProp extends "onSuccess" | "onError",
> = {
  [K in keyof TStateNodes]: TStateNodes[K] extends Record<TProp, infer TTrans>
    ? ExtractTargets<TTrans> extends infer TTarget
      ? TTarget extends keyof TStateNodes
        ? TStateNodes[TTarget] extends { entry: unknown }
          ? undefined extends ExtractEntryPayload<TStateNodes[TTarget]>
            ? never
            : K
          : never
        : never
      : never
    : never;
}[keyof TStateNodes];

/**
 * An entry on the initial state runs when the actor is created, without a
 * payload, so it must accept `undefined` as payload.
 */
type InvalidInitialEntryPayload<
  TStateNodes,
  TInitial extends string,
> = TInitial extends keyof TStateNodes
  ? TStateNodes[TInitial] extends { entry: unknown }
    ? undefined extends ExtractEntryPayload<TStateNodes[TInitial]>
      ? never
      : TInitial
    : never
  : never;

type MachineConfigOk<TContext, TStates, TInitial extends string> = {
  initial: TInitial;
  states: TStates & ValidatedStateNodes<TContext, TStates>;
  onActorError?: ActorErrorHandler<TContext, keyof TStates & string>;
};

type MachineConfigWithError<
  TContext,
  TStates,
  TInitial extends string,
  TMessage extends string,
> = MachineConfigOk<TContext, TStates, TInitial> & { __error: TMessage };

type ValidateChainedEntries<TContext, TStates, TInitial extends string> =
  InvalidChainedEntryTarget<TStates, "onSuccess"> extends infer TBadSuccess
    ? [TBadSuccess] extends [never]
      ? InvalidChainedEntryTarget<TStates, "onError"> extends infer TBadError
        ? [TBadError] extends [never]
          ? MachineConfigOk<TContext, TStates, TInitial>
          : MachineConfigWithError<
              TContext,
              TStates,
              TInitial,
              `Transition target in onError for state '${TBadError & string}' has an entry that requires a payload; chained entries run without a payload`
            >
        : never
      : MachineConfigWithError<
          TContext,
          TStates,
          TInitial,
          `Transition target in onSuccess for state '${TBadSuccess & string}' has an entry that requires a payload; chained entries run without a payload`
        >
    : never;

type ValidateInitialEntry<TContext, TStates, TInitial extends string> =
  InvalidInitialEntryPayload<TStates, TInitial> extends infer TBadInitial
    ? [TBadInitial] extends [never]
      ? ValidateChainedEntries<TContext, TStates, TInitial>
      : MachineConfigWithError<
          TContext,
          TStates,
          TInitial,
          `Initial state '${TBadInitial & string}' has an entry that requires a payload; initial entries run without a payload when the actor is created`
        >
    : never;

type ValidateGuardPayloads<TContext, TStates, TInitial extends string> =
  InvalidGuardPayload<TStates> extends infer TBadGuard
    ? [TBadGuard] extends [never]
      ? ValidateInitialEntry<TContext, TStates, TInitial>
      : MachineConfigWithError<
          TContext,
          TStates,
          TInitial,
          `Guard payload in on for state '${TBadGuard & string}' is incompatible with its target entry payload; annotate the guard payload as a supertype of the entry payload`
        >
    : never;

type ValidateEventTargets<TContext, TStates, TInitial extends string> =
  InvalidEventTarget<TStates> extends infer TBadEvent
    ? [TBadEvent] extends [never]
      ? ValidateGuardPayloads<TContext, TStates, TInitial>
      : MachineConfigWithError<
          TContext,
          TStates,
          TInitial,
          `Transition target in on for state '${TBadEvent & string}' must be one of defined states`
        >
    : never;

type ValidateErrorTargets<TContext, TStates, TInitial extends string> =
  InvalidErrorTarget<TStates> extends infer TBadError
    ? [TBadError] extends [never]
      ? ValidateEventTargets<TContext, TStates, TInitial>
      : MachineConfigWithError<
          TContext,
          TStates,
          TInitial,
          `Transition target in onError for state '${TBadError & string}' must be one of defined states`
        >
    : never;

type ValidateSuccessTargets<TContext, TStates, TInitial extends string> =
  InvalidSuccessTarget<TStates> extends infer TBadSuccess
    ? [TBadSuccess] extends [never]
      ? ValidateErrorTargets<TContext, TStates, TInitial>
      : MachineConfigWithError<
          TContext,
          TStates,
          TInitial,
          `Transition target in onSuccess for state '${TBadSuccess & string}' must be one of defined states`
        >
    : never;

/**
 * Validates machine config - adds __error property if any entry returns wrong type.
 * This forces TypeScript to error when the config is passed to machine().
 *
 * Validation rules:
 * - Entry return type must have exactly the same keys as TContext (no extra, no missing)
 * - Entry return values must be assignable to TContext values (allows narrower types)
 * - Throwing functions (never return type) are always valid
 * - Every transition target (`on`, including arrays, `onSuccess`, `onError`)
 *   must be one of the defined states
 * - A branch guard's annotated payload must accept its target's entry
 *   payload (entry payload assignable to the annotation)
 * - Entries reachable without a payload (initial state, chained
 *   `onSuccess`/`onError` targets) must accept `undefined` as payload
 *
 * Examples:
 * - `{ stripeCustomerId: string }` → `{ stripeCustomerId: string | undefined }` ✅ (narrower value)
 * - `{ stripeCustomerld: string }` → `{ stripeCustomerId: string }` ❌ (typo in key)
 * - `{ stripeCustomerId: string, extra: number }` → `{ stripeCustomerId: string }` ❌ (extra key)
 */
export type ValidatedMachineConfig<TContext, TStates, TInitial extends string> =
  HasInvalidEntry<TContext, TStates> extends infer TInvalidEntry
    ? [TInvalidEntry] extends [never]
      ? ValidateSuccessTargets<TContext, TStates, TInitial>
      : MachineConfigWithError<
          TContext,
          TStates,
          TInitial,
          `Entry in state '${TInvalidEntry & string}' must return exactly the context type`
        >
    : never;

// ============================================================
// State Node Types
// ============================================================

/**
 * Transition target definition
 */
export interface TransitionTarget<TStates extends string> {
  target: TStates;
}

export type TransitionGuard<TContext, TPayload = undefined, TError = never> = [
  TError,
] extends [never]
  ? [TPayload] extends [undefined]
    ? (ctx: TContext) => boolean
    : (ctx: TContext, payload: TPayload) => boolean
  : (ctx: TContext, error: TError) => boolean;

/**
 * Payload delivered to the onActorError observer
 */
export interface ActorErrorPayload<TContext, TStates extends string> {
  id: string;
  state: TStates;
  error: unknown;
  context: TContext;
}

export type ActorErrorHandler<TContext, TStates extends string> = (
  payload: ActorErrorPayload<TContext, TStates>,
) => void | Promise<void>;

export interface TransitionBranch<
  TContext,
  TStates extends string,
  TPayload = undefined,
  TError = never,
> extends TransitionTarget<TStates> {
  guard?: TransitionGuard<TContext, TPayload, TError>;
}

export interface EventTransitionBranch<
  TContext,
  TStates extends string,
  TPayload,
> extends TransitionTarget<TStates> {
  /**
   * Guard payload types are never inferred from the target: annotate the
   * parameter with the concrete payload shape (usually the target entry's
   * payload type, or the shape this branch needs when the target is a plain
   * state). An unannotated payload is `unknown`; reading properties from it
   * is a compile error. When no branch target has an entry requiring a
   * payload, a concrete annotation also becomes the `send`/`can` payload
   * type — see `PayloadForEvent`.
   *
   * Method syntax (bivariant) so a guard may annotate its payload with the
   * concrete entry payload type even where the loose input constraint only
   * knows the payload as `unknown`.
   */
  guard?(ctx: TContext, payload: TPayload): boolean;
}

export type EventTransitionDefinition<
  TContext,
  TStates extends string,
  TPayload,
> =
  | TransitionTarget<TStates>
  | readonly EventTransitionBranch<TContext, TStates, TPayload>[];

export type SuccessTransitionDefinition<TContext, TStates extends string> =
  | TransitionTarget<TStates>
  | readonly TransitionBranch<TContext, TStates>[];

export type ErrorTransitionDefinition<
  TContext,
  TStates extends string,
  TError = unknown,
> =
  | TransitionTarget<TStates>
  | readonly TransitionBranch<TContext, TStates, undefined, TError>[];

type ExtractTargets<TTransition> = TTransition extends { target: infer TTarget }
  ? TTarget
  : TTransition extends readonly (infer TBranch)[]
    ? TBranch extends { target: infer TTarget }
      ? TTarget
      : never
    : never;

/**
 * State node without entry (simple state)
 */
export interface SimpleStateNode<TStates extends string> {
  on?: Record<string, EventTransitionDefinition<unknown, TStates, unknown>>;
  entry?: undefined;
  onSuccess?: undefined;
  onError?: undefined;
}

/**
 * State node with entry (must have onSuccess, optionally onError)
 */
export interface EntryStateNode<TContext, TStates extends string, TPayload> {
  on?: Record<string, EventTransitionDefinition<TContext, TStates, unknown>>;
  entry: (ctx: TContext, event: TPayload) => TContext | Promise<TContext>;
  onSuccess: SuccessTransitionDefinition<TContext, TStates>;
  onError?: ErrorTransitionDefinition<TContext, TStates>;
}

/**
 * Union of all state node types
 */
export type StateNode<TContext, TStates extends string> =
  | SimpleStateNode<TStates>
  | EntryStateNode<TContext, TStates, unknown>;

/**
 * A looser state node type for input validation - preserves entry function types
 */
export type InputStateNode<TContext> =
  | {
      on?: Record<string, EventTransitionDefinition<TContext, string, unknown>>;
      entry?: undefined;
      onSuccess?: undefined;
      onError?: undefined;
    }
  | {
      on?: Record<string, EventTransitionDefinition<TContext, string, unknown>>;
      // biome-ignore lint/suspicious/noExplicitAny: Need any to preserve the actual event type from user input
      entry: (ctx: TContext, event: any) => TContext | Promise<TContext>;
      onSuccess: SuccessTransitionDefinition<TContext, string>;
      onError?: ErrorTransitionDefinition<TContext, string>;
    };

type EventTransitionBranchForTarget<
  TContext,
  TStateNodes,
  TTarget extends keyof TStateNodes & string,
> =
  ExtractEntryPayload<TStateNodes[TTarget]> extends infer TPayload
    ? { target: TTarget } & ([TPayload] extends [undefined]
        ? // Plain or payload-free entry target: the guard payload is the
          // branch's own annotation, so allow any (see PayloadForEvent).
          { guard?(ctx: TContext, payload: unknown): boolean }
        : { guard?: (ctx: TContext, payload: TPayload) => boolean })
    : never;

type EventTransitionForStateNodes<TContext, TStateNodes> =
  | {
      [TTarget in keyof TStateNodes & string]: EventTransitionBranchForTarget<
        TContext,
        TStateNodes,
        TTarget
      >;
    }[keyof TStateNodes & string]
  | readonly {
      [TTarget in keyof TStateNodes & string]: EventTransitionBranchForTarget<
        TContext,
        TStateNodes,
        TTarget
      >;
    }[keyof TStateNodes & string][];

type SuccessTransitionBranchForTarget<
  TContext,
  TStateNodes,
  TTarget extends keyof TStateNodes & string,
> = {
  target: TTarget;
  guard?: (ctx: TContext) => boolean;
};

type SuccessTransitionForStateNodes<TContext, TStateNodes> =
  | {
      [TTarget in keyof TStateNodes & string]: SuccessTransitionBranchForTarget<
        TContext,
        TStateNodes,
        TTarget
      >;
    }[keyof TStateNodes & string]
  | readonly {
      [TTarget in keyof TStateNodes & string]: SuccessTransitionBranchForTarget<
        TContext,
        TStateNodes,
        TTarget
      >;
    }[keyof TStateNodes & string][];

type ErrorTransitionBranchForTarget<
  TContext,
  TStateNodes,
  TTarget extends keyof TStateNodes & string,
> = {
  target: TTarget;
  guard?: (ctx: TContext, error: unknown) => boolean;
};

type ErrorTransitionForStateNodes<TContext, TStateNodes> =
  | {
      [TTarget in keyof TStateNodes & string]: ErrorTransitionBranchForTarget<
        TContext,
        TStateNodes,
        TTarget
      >;
    }[keyof TStateNodes & string]
  | readonly {
      [TTarget in keyof TStateNodes & string]: ErrorTransitionBranchForTarget<
        TContext,
        TStateNodes,
        TTarget
      >;
    }[keyof TStateNodes & string][];

type ValidatedOnMap<TContext, TStateNodes, TOn> =
  TOn extends Record<string, unknown>
    ? {
        [E in keyof TOn & string]: EventTransitionForStateNodes<
          TContext,
          TStateNodes
        >;
      }
    : TOn;

export type ValidatedStateNodes<TContext, TStateNodes> = {
  [K in keyof TStateNodes]: TStateNodes[K] extends {
    entry: infer TEntry;
  }
    ? // biome-ignore lint/suspicious/noExplicitAny: required to test callable shape of user entry
      TEntry extends (...args: any[]) => any
      ? {
          on?: TStateNodes[K] extends { on?: infer TOn }
            ? ValidatedOnMap<TContext, TStateNodes, TOn>
            : undefined;
          entry: TEntry;
          onSuccess: SuccessTransitionForStateNodes<TContext, TStateNodes>;
          onError?: ErrorTransitionForStateNodes<TContext, TStateNodes>;
        }
      : never
    : {
        on?: TStateNodes[K] extends { on?: infer TOn }
          ? ValidatedOnMap<TContext, TStateNodes, TOn>
          : undefined;
        entry?: undefined;
        onSuccess?: undefined;
        onError?: undefined;
      };
};

// ============================================================
// Machine Config Types
// ============================================================

/**
 * Machine configuration
 */
export interface MachineConfig<
  TContext,
  TStates extends string,
  TStateNodes extends Record<TStates, StateNode<TContext, TStates>>,
> {
  initial: TStates;
  states: TStateNodes;
  onActorError?: ActorErrorHandler<TContext, TStates>;
}

/**
 * Input config type for looser inference
 */
export interface InputMachineConfig<TStateNodes> {
  initial: string;
  states: TStateNodes;
  onActorError?: ActorErrorHandler<unknown, string>;
}

// ============================================================
// Type Utilities for Inference
// ============================================================

/**
 * Extract state names from config
 */
export type InferStatesFromConfig<TConfig> =
  TConfig extends MachineConfig<
    infer _TContext,
    infer TStates,
    infer _TStateNodes
  >
    ? TStates
    : never;

/**
 * Extract all event names from state nodes (internal utility)
 */
// biome-ignore lint/correctness/noUnusedVariables: internal helper kept for library consumers using type utilities
type ExtractEventsFromStateNodes<TStateNodes> =
  TStateNodes extends Record<string, { on?: infer TOn }>
    ? TOn extends Record<string, unknown>
      ? keyof TOn
      : never
    : never;

/**
 * Extract events from config
 */
export type InferEventsFromConfig<TConfig> =
  TConfig extends MachineConfig<
    infer _TContext,
    infer _TStates,
    infer TStateNodes
  >
    ? {
        [K in keyof TStateNodes]: TStateNodes[K] extends { on?: infer TOn }
          ? TOn extends Record<string, unknown>
            ? keyof TOn
            : never
          : never;
      }[keyof TStateNodes]
    : never;

/**
 * Extract events from state nodes record
 */
export type InferEventsFromStateNodes<TStateNodes> = {
  [K in keyof TStateNodes]: TStateNodes[K] extends { on?: infer TOn }
    ? TOn extends Record<string, unknown>
      ? keyof TOn
      : never
    : never;
}[keyof TStateNodes];

// ============================================================
// Machine Definition Inference Utilities
// ============================================================

/**
 * Infer all possible states from a machine definition.
 *
 * @example
 * ```ts
 * const myMachine = machine<MyContext>().define({ ... });
 * type States = InferStates<typeof myMachine>;
 * // → "idle" | "loading" | "success" | "error"
 * ```
 */
export type InferStates<TMachine> =
  TMachine extends MachineDefinition<
    infer _TContext,
    infer TStates,
    infer _TEvents,
    infer _TStateNodes
  >
    ? TStates
    : never;

/**
 * Infer all possible events from a machine definition.
 *
 * @example
 * ```ts
 * const myMachine = machine<MyContext>().define({ ... });
 * type Events = InferEvents<typeof myMachine>;
 * // → "start" | "stop" | "reset"
 * ```
 */
export type InferEvents<TMachine> =
  TMachine extends MachineDefinition<
    infer _TContext,
    infer _TStates,
    infer TEvents,
    infer _TStateNodes
  >
    ? TEvents
    : never;

/**
 * Infer context type from a machine definition.
 *
 * @example
 * ```ts
 * const myMachine = machine<MyContext>().define({ ... });
 * type Context = InferContext<typeof myMachine>;
 * // → { count: number; user: string | null }
 * ```
 */
export type InferContext<TMachine> =
  TMachine extends MachineDefinition<
    infer TContext,
    infer _TStates,
    infer _TEvents,
    infer _TStateNodes
  >
    ? TContext
    : never;

/**
 * Find target state for an event from any state
 * Iterates through all states and finds which ones define a transition for TEvent
 */
export type TargetStateForEvent<TStateNodes, TEvent extends string> = {
  [K in keyof TStateNodes]: TStateNodes[K] extends {
    on?: infer TOn;
  }
    ? TOn extends Record<string, unknown>
      ? TEvent extends keyof TOn
        ? ExtractTargets<TOn[TEvent]>
        : never
      : never
    : never;
}[keyof TStateNodes];

/**
 * Extract payload type from entry function of a state.
 *
 * Payload-free entries — functions taking fewer than two parameters, such
 * as `(ctx) => ...` or `() => { throw ... }` — yield `undefined`, meaning
 * `send` needs no payload argument for transitions into that state. Entries
 * with a second parameter yield that parameter's type (which may itself be
 * explicitly `undefined`).
 */
export type ExtractEntryPayload<TStateNode> = TStateNode extends {
  entry: infer TEntry;
}
  ? TEntry extends (...args: infer TArgs) => unknown
    ? TArgs extends [unknown, infer TPayload, ...unknown[]]
      ? TPayload
      : undefined
    : undefined
  : undefined;

/**
 * Extract a guard's declared payload type from one transition branch.
 *
 * Guards do not get their payload type inferred: an unannotated second
 * parameter is `unknown` (accessing its properties is a compile error —
 * annotate it, e.g. `(ctx, payload: { code: string }) => ...`). A
 * concrete annotation contributes to `send`/`can` arity only when no
 * target entry requires a payload; `unknown` contributes `undefined`,
 * preserving the arity the target entry alone would give. Context-only
 * guards (one parameter) contribute `undefined`.
 */
type GuardPayloadFromArgs<TArgs> =
  // Indexed access also covers defaulted/optional second parameters,
  // which appear as optional tuple elements (declared type | undefined)
  // and so fail required-element tuple patterns.
  TArgs extends readonly unknown[]
    ? 1 extends keyof TArgs
      ? TArgs[1]
      : undefined
    : undefined;

type ExtractGuardPayload<TBranch> = TBranch extends { guard: infer TGuard }
  ? TGuard extends (...args: infer TArgs) => unknown
    ? GuardPayloadFromArgs<TArgs> extends infer TPayload
      ? [TPayload] extends [unknown]
        ? [unknown] extends [TPayload]
          ? undefined
          : TPayload
        : TPayload
      : undefined
    : undefined
  : undefined;

type GuardPayloadsOfTransition<TTransition> =
  TTransition extends readonly (infer TBranch)[]
    ? ExtractGuardPayload<TBranch>
    : ExtractGuardPayload<TTransition>;

type GuardPayloadForEvent<TStateNodes, TEvent extends string> = {
  [K in keyof TStateNodes]: TStateNodes[K] extends { on?: infer TOn }
    ? TOn extends Record<string, unknown>
      ? TEvent extends keyof TOn
        ? GuardPayloadsOfTransition<TOn[TEvent]>
        : never
      : never
    : never;
}[keyof TStateNodes];

type EntryPayloadForEvent<TStateNodes, TEvent extends string> =
  TargetStateForEvent<TStateNodes, TEvent> extends infer TTarget
    ? TTarget extends keyof TStateNodes
      ? ExtractEntryPayload<TStateNodes[TTarget]>
      : undefined
    : undefined;

/**
 * Entry payloads take precedence: a wider guard annotation (e.g. a guard
 * accepting `{ name }` for an entry requiring `{ name, amount }`) must
 * not widen the required payload to `{ name } | { name, amount }`, which
 * would let callers omit `amount` the entry needs. Guard annotations
 * only supply the payload when no target entry requires one (plain
 * targets), where the annotated guard payload is the payload.
 */
type RawPayloadForEvent<TStateNodes, TEvent extends string> =
  Exclude<
    EntryPayloadForEvent<TStateNodes, TEvent>,
    undefined
  > extends infer TEntryPayload
    ? [TEntryPayload] extends [never]
      ? GuardPayloadForEvent<TStateNodes, TEvent>
      : TEntryPayload
    : never;

/**
 * Get payload for an event from its targets' entry functions, falling
 * back to its branches' concrete guard annotations when no target entry
 * requires a payload.
 *
 * The same event name may target an entry state from one state and a plain
 * state from another, and a guarded branch may fall back to a plain target.
 * The `undefined` contributed by plain targets and payload-free branches is
 * not part of the result when anything requires a payload: if an entry (or
 * a guard-only annotation) requires a payload, `send` and `can` require
 * that payload (the actor type cannot know which state is current, and the
 * same payload is passed to every guard evaluated for the event). When
 * nothing requires a payload, the result is exactly `undefined` and
 * `send`/`can` take no payload argument.
 */
export type PayloadForEvent<TStateNodes, TEvent extends string> =
  RawPayloadForEvent<TStateNodes, TEvent> extends infer Raw
    ? [Exclude<Raw, undefined>] extends [never]
      ? undefined
      : Exclude<Raw, undefined>
    : undefined;

// ============================================================
// Machine Definition (returned by machine())
// ============================================================

export interface MachineDefinition<
  TContext,
  TStates extends string,
  TEvents extends string,
  TStateNodes,
> {
  config: {
    initial: TStates;
    states: TStateNodes;
    onActorError?: ActorErrorHandler<TContext, TStates>;
  };
  _types: {
    context: TContext;
    states: TStates;
    events: TEvents;
  };
}

// ============================================================
// Snapshot and Adapter
// ============================================================

export interface Snapshot<TContext, TStates extends string> {
  id: string;
  state: TStates;
  errorMessage: string;
  context: TContext;
  createdAt: Date;
  updatedAt: Date;
  /**
   * Optimistic-concurrency version. Built-in adapters always set it: it
   * starts at `0` on create and increments by exactly 1 on every save.
   * Snapshots persisted before versions existed may lack it; built-in
   * adapters treat a missing version as `0`.
   *
   * When `save` receives a snapshot with version `N`, it must persist it
   * only if the stored version is exactly `N - 1` (atomic compare-and-swap)
   * and throw `ActorConflictError` otherwise. Custom adapters that ignore
   * `version` keep working unchanged, but get no stale-write protection.
   */
  version?: number;
}

export interface Adapter<TContext, TStates extends string> {
  load(id: string): Promise<Snapshot<TContext, TStates> | null>;
  create(
    id: string,
    state: TStates,
    context: TContext,
  ): Promise<Snapshot<TContext, TStates>>;
  /**
   * Persist a snapshot. See `Snapshot.version`: implementations with a
   * versioned snapshot must reject stale writes with `ActorConflictError`.
   */
  save(snapshot: Snapshot<TContext, TStates>): Promise<void>;
}

// ============================================================
// Actor Interface
// ============================================================

/**
 * Arguments for `send`/`can`: a payload argument is required exactly when
 * some target of the event has an entry requiring a payload (that entry
 * payload type), or — when no target entry requires one — some branch
 * guard annotates a concrete payload type. Payload-free entries (fewer
 * than two parameters, or a payload typed `undefined`) and context-only
 * guards need no second argument.
 */
export type ActorSendArgs<TStateNodes, E extends string> =
  PayloadForEvent<TStateNodes, E> extends infer TPayload
    ? [TPayload] extends [undefined]
      ? [event: E]
      : [event: E, payload: TPayload]
    : [event: E];

/**
 * Actor send method - payload is required if target state has entry, otherwise no payload
 */
export type ActorSendMethod<
  TContext,
  TStates extends string,
  TEvents extends string,
  TStateNodes,
> = <E extends TEvents>(
  ...args: ActorSendArgs<TStateNodes, E & string>
) => Promise<Actor<TContext, TStates, TEvents, TStateNodes>>;

/**
 * Actor can method - synchronously checks whether `send` with the same
 * arguments would match a transition from the current state (evaluates
 * guards, including payload guards when a payload is supplied). A guard
 * that throws makes `can` throw, matching `send`.
 */
export type ActorCanMethod<TEvents extends string, TStateNodes> = <
  E extends TEvents,
>(
  ...args: ActorSendArgs<TStateNodes, E & string>
) => boolean;

export interface Actor<
  TContext,
  TStates extends string,
  TEvents extends string,
  TStateNodes,
> {
  readonly id: string;
  readonly state: TStates;
  readonly context: TContext;
  /** Message of the entry error handled by the last `onError` transition, or `""`. */
  readonly errorMessage: string;
  /**
   * Non-empty events available from the current state for its current
   * context. An event is listed when a branch is unguarded, a
   * context-only guard (`guard.length <= 1`) matches the current context,
   * is a payload guard (`guard.length > 1` — kept as a candidate and never
   * called without a payload), or a context-only guard throws (kept as a
   * candidate rather than throwing from this property). An event whose
   * branches are all context-only guards returning false is omitted. Use
   * `can(event, payload?)` for the exact check with a concrete payload —
   * a listed payload candidate may still be rejected by `can`/`send`.
   *
   * Evaluated lazily on first access (never during construction or
   * hydration) with a cloned context; the frozen result is cached per
   * actor, and `send` returns a refreshed actor. Because
   * `Function.length` stops counting at the first default or rest
   * parameter, `(ctx, payload = {...}) => ...` reports length 1 and is
   * evaluated as context-only with `undefined` (its default applies): if
   * the default does not match, the event is omitted even though `can`
   * with another payload could pass. Declare the payload parameter
   * without a default to get candidate treatment.
   */
  readonly nextEvents: readonly TEvents[];
  send: ActorSendMethod<TContext, TStates, TEvents, TStateNodes>;
  can: ActorCanMethod<TEvents, TStateNodes>;
}

// ============================================================
// Bound Machine Interface
// ============================================================

export interface BoundMachine<
  TContext,
  TStates extends string,
  TEvents extends string,
  TStateNodes,
> {
  createActor(
    id: string,
    context: TContext,
  ): Promise<Actor<TContext, TStates, TEvents, TStateNodes>>;
  getActor(
    id: string,
  ): Promise<Actor<TContext, TStates, TEvents, TStateNodes> | null>;
}
