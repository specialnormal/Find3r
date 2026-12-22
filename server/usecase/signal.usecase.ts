import { Deferred, Effect, Option, Scope, Semaphore, Stream, SubscriptionRef } from "effect"

import type { ValueOf } from "@/shared/config/value.config"

/** A counter that says "something changed". Steps a reader misses collapse into one. */
export interface Signal {
  readonly bump: Effect.Effect<void>
  readonly now: () => number
  /** Waits until the counter has passed `seen`. */
  readonly after: (seen: number) => Effect.Effect<void>
}

export const MakeSignal: Effect.Effect<Signal> = Effect.map(SubscriptionRef.make(0), (ref) => ({
  bump: SubscriptionRef.update(ref, (count) => count + 1),
  now: () => SubscriptionRef.getUnsafe(ref),
  after: (seen) =>
    SubscriptionRef.changes(ref).pipe(
      Stream.filter((count) => count > seen),
      Stream.runHead,
      Effect.asVoid
    )
}))

/**
 * State now and after changes, at most once per `gap`. A slow reader gets the newest state, never a backlog.
 * Ends after a `last` value, or when `read` finds nothing.
 */
export const Follow = <A, E>(
  signal: Signal,
  read: Effect.Effect<{ readonly value: A; readonly last: boolean } | undefined, E>,
  gapMillis: number
): Stream.Stream<A, E> =>
  Stream.paginate(Option.none<number>(), (seen) =>
    Effect.gen(function* () {
      if (Option.isSome(seen)) {
        if (gapMillis > 0) yield* Effect.sleep(gapMillis)
        yield* signal.after(seen.value)
      }
      // The count is taken before the state, so a change in between is sent again rather than lost.
      const now = signal.now()
      const found = yield* read
      const next = found === undefined || found.last ? Option.none() : Option.some(Option.some(now))
      return [found === undefined ? [] : [found.value], next] as const
    })
  )

/** Runs effects of the same name one after another, in order of arrival. */
export const MakeMutex = <K>() => {
  const held = new Map<K, { readonly gate: Semaphore.Semaphore; user: number }>()
  return {
    size: () => held.size,
    run: <A, E, R>(name: K, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      Effect.suspend(() => {
        const slot = held.get(name) ?? { gate: Semaphore.makeUnsafe(1), user: 0 }
        held.set(name, slot)
        slot.user++
        return slot.gate.withPermit(effect).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (--slot.user === 0) held.delete(name)
            })
          )
        )
      })
  }
}

/** What a command does with an upload, which decides about the requests that are still sending bytes to it. */
export const Ending = {
  /** Waits for parts that are not stored yet. A second copy of a stored part is of no use any more. */
  FINISH: "finish",
  /** Waits for nothing that a browser still has to send. */
  DROP: "drop"
} as const
export type Ending = ValueOf<typeof Ending>

const FlightLimit = 1_000

/**
 * The requests of one browser upload, and the commands that end it. Every request joins before it asks for memory, and
 * a command that needs the upload for itself waits for all of them, so a request in memory never waits for a command.
 */
export const MakeFlight = () => {
  const free = Semaphore.makeUnsafe(FlightLimit)
  // One waiter at a time. Otherwise new requests would overtake a command for as long as they keep coming.
  const turn = Semaphore.makeUnsafe(1)
  const ending: Ending[] = []
  const flying = new Set<{ readonly isSpare: () => boolean; readonly cut: Deferred.Deferred<void> }>()

  const isUseless = (isSpare: () => boolean) =>
    ending.includes(Ending.DROP) || (ending.includes(Ending.FINISH) && isSpare())
  const review = Effect.suspend(() =>
    Effect.forEach(
      Array.from(flying).filter(({ isSpare }) => isUseless(isSpare)),
      ({ cut }) => Deferred.succeed(cut, undefined),
      { discard: true }
    )
  )
  return {
    /** Runs one request, or cuts it short and answers None when a command makes it useless. */
    join: <A, E, R>(isSpare: () => boolean, request: Effect.Effect<A, E, R>): Effect.Effect<Option.Option<A>, E, R> =>
      Effect.acquireUseRelease(
        Scope.make(),
        (scope) =>
          turn.withPermit(Semaphore.takeScoped(free, 1)).pipe(
            Scope.provide(scope),
            Effect.andThen(
              Effect.suspend(() => {
                if (isUseless(isSpare)) return Effect.succeedNone
                const own = { isSpare, cut: Deferred.makeUnsafe<void>() }
                flying.add(own)
                return Effect.raceFirst(
                  Effect.asSome(request),
                  Effect.as(Deferred.await(own.cut), Option.none<A>())
                ).pipe(Effect.ensuring(Effect.sync(() => flying.delete(own))))
              })
            )
          ),
        Scope.close
      ),
    /** Announces a command from before it waits for anything until it is over. */
    end: <A, E, R>(kind: Ending, command: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      Effect.acquireUseRelease(
        Effect.suspend(() => {
          ending.push(kind)
          return review
        }),
        () => command,
        () => Effect.sync(() => void ending.splice(ending.indexOf(kind), 1))
      ),
    /** Looks at the requests again, after one of them has stored a part. */
    review,
    /** Runs while no request is on its way. */
    alone: <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      turn.withPermit(free.withPermits(FlightLimit)(effect))
  }
}
export type Flight = ReturnType<typeof MakeFlight>

/** A part of a bucket or disk that a job reads or changes. */
export interface Territory {
  readonly place: string
  readonly prefix: string
}

const overlaps = (left: ReadonlyArray<Territory>, right: ReadonlyArray<Territory>) =>
  left.some((one) =>
    right.some(
      (other) =>
        one.place === other.place && (one.prefix.startsWith(other.prefix) || other.prefix.startsWith(one.prefix))
    )
  )

/** Serializes jobs on overlapping territory. Waiting only for earlier jobs keeps it free of deadlock. */
export const MakeLane = () => {
  const queue = new Set<{ readonly territory: ReadonlyArray<Territory>; readonly left: Deferred.Deferred<void> }>()
  return {
    /** Takes a place in the queue at once, so the order of calls is the order of work. */
    join: (territory: ReadonlyArray<Territory>) => {
      const earlier = Array.from(queue).filter((other) => overlaps(other.territory, territory))
      const own = { territory, left: Deferred.makeUnsafe<void>() }
      queue.add(own)
      return {
        ready: Effect.forEach(earlier, ({ left }) => Deferred.await(left), { discard: true }),
        leave: Effect.suspend(() => {
          queue.delete(own)
          return Effect.asVoid(Deferred.succeed(own.left, undefined))
        })
      }
    }
  }
}
