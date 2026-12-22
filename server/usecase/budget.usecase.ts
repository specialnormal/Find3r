import { Context, Effect, Layer, Scope, Semaphore } from "effect"

import { TransferLimit } from "@/shared/config/transfer.config"

export interface ByteBudgetInterface {
  readonly limit: number
  /**
   * Runs the effect while holding this many bytes. Never nest it: a holder that waits for more bytes could wait
   * for itself. Callers must refuse sizes above `limit` first, because those can never be served.
   */
  readonly within: <A, E, R>(byte: number, effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
}

/** The bytes that uploads and jobs may buffer at once, shared by the whole process. */
export class ByteBudget extends Context.Service<ByteBudget, ByteBudgetInterface>()("find3r/ByteBudget") {}

export const ByteBudgetFrom = (limit: number) =>
  Layer.effect(
    ByteBudget,
    Effect.gen(function* () {
      const free = yield* Semaphore.make(limit)
      // Effect's semaphore lets small requests overtake large ones. One waiter at a time keeps arrival order.
      const turn = yield* Semaphore.make(1)
      return ByteBudget.of({
        limit,
        within: (byte, effect) =>
          byte > limit
            ? Effect.die(new Error(`${byte} bytes can never fit in a budget of ${limit}.`))
            : Effect.acquireUseRelease(
                Scope.make(),
                // The scope owns the bytes from the moment they are taken, so an interruption cannot leak them.
                (scope) =>
                  turn.withPermit(Semaphore.takeScoped(free, byte)).pipe(Scope.provide(scope), Effect.andThen(effect)),
                Scope.close
              )
      })
    })
  )

export const ByteBudgetLayer = ByteBudgetFrom(TransferLimit.BUDGET)
