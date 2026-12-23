import { expect, it } from "@effect/vitest"
import { Deferred, Effect, Fiber, Schema } from "effect"

import { ByteBudget, ByteBudgetFrom } from "./budget.usecase"

const Size = Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 })))

it.effect.prop(
  "never holds more than its limit and lets everyone through",
  [Size],
  ([size]) =>
    Effect.gen(function* () {
      const budget = yield* ByteBudget
      let held = 0
      let peak = 0
      const work = (byte: number) =>
        budget.within(
          byte,
          Effect.gen(function* () {
            held += byte
            peak = Math.max(peak, held)
            yield* Effect.yieldNow
            held -= byte
          })
        )
      yield* Effect.forEach(size, work, { concurrency: "unbounded", discard: true })
      expect(peak).toBeLessThanOrEqual(100)
      expect(held).toBe(0)
    }).pipe(Effect.provide(ByteBudgetFrom(100))),
  { arbitrary: { runs: 50 } }
)

it.effect("does not let small requests overtake a large one, and frees an interrupted place", () =>
  Effect.gen(function* () {
    const budget = yield* ByteBudget
    const hold = yield* Deferred.make<void>()
    const order: string[] = []
    const note = (text: string) => Effect.sync(() => void order.push(text))
    const first = yield* Effect.forkChild(budget.within(60, Deferred.await(hold)))
    const gone = yield* Effect.forkChild(budget.within(100, note("gone")))
    const large = yield* Effect.forkChild(budget.within(100, note("large")))
    const small = yield* Effect.forkChild(budget.within(10, note("small")))
    yield* Effect.yieldNow
    yield* Fiber.interrupt(gone)
    expect(order).toEqual([])
    yield* Deferred.succeed(hold, undefined)
    yield* Fiber.joinAll([first, large, small])
    expect(order).toEqual(["large", "small"])
  }).pipe(Effect.provide(ByteBudgetFrom(100)))
)

it.effect("says up front when a request can never fit", () =>
  Effect.gen(function* () {
    const budget = yield* ByteBudget
    expect(budget.limit).toBe(100)
    const exit = yield* Effect.exit(budget.within(101, Effect.void))
    expect(exit._tag).toBe("Failure")
  }).pipe(Effect.provide(ByteBudgetFrom(100)))
)
