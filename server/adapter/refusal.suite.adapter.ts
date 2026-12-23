import { Effect } from "effect"

/** The error of something that must fail. `Effect.flip` would report a success as "Unknown error: undefined". */
export const RefusalOf = <A, E, R>(work: Effect.Effect<A, E, R>): Effect.Effect<E, never, R> =>
  Effect.matchEffect(work, {
    onFailure: Effect.succeed,
    onSuccess: (value) => Effect.die(new Error(`This had to fail, but it gave ${String(value)}.`))
  })
