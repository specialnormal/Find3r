import { expect, it } from "@effect/vitest"
import { Deferred, Effect, Fiber, Option, Queue, Stream } from "effect"
import { TestClock } from "effect/testing"

import { Ending, Follow, MakeFlight, MakeLane, MakeMutex, MakeSignal } from "./signal.usecase"

it.effect("sends the state at once, then only the latest state after the gap", () =>
  Effect.gen(function* () {
    const signal = yield* MakeSignal
    const seen = yield* Queue.unbounded<number>()
    let state = 1
    const set = (next: number) =>
      Effect.andThen(
        Effect.sync(() => void (state = next)),
        signal.bump
      )
    const stream = Follow(
      signal,
      Effect.sync(() => ({ value: state, last: state === 9 })),
      250
    )
    const fiber = yield* Effect.forkScoped(Stream.runForEach(stream, (value) => Queue.offer(seen, value)))
    expect(yield* Queue.take(seen)).toBe(1)
    yield* set(2)
    yield* set(3)
    yield* TestClock.adjust(249)
    expect(yield* Queue.size(seen)).toBe(0)
    yield* TestClock.adjust(1)
    expect(yield* Queue.take(seen)).toBe(3)
    yield* set(9)
    yield* TestClock.adjust(250)
    expect(yield* Queue.take(seen)).toBe(9)
    yield* Fiber.join(fiber)
  })
)

const nothing = (): { readonly value: number; readonly last: boolean } | undefined => undefined

it.effect("ends when there is nothing left to follow", () =>
  Effect.gen(function* () {
    const signal = yield* MakeSignal
    expect(yield* Stream.runCollect(Follow(signal, Effect.sync(nothing), 0))).toEqual([])
  })
)

it.effect("runs one effect per name at a time and forgets idle names", () =>
  Effect.gen(function* () {
    const mutex = MakeMutex<string>()
    const hold = yield* Deferred.make<void>()
    const order: string[] = []
    const note = (text: string) => Effect.sync(() => void order.push(text))
    const first = yield* Effect.forkChild(mutex.run("a", Effect.andThen(Deferred.await(hold), note("first"))))
    const second = yield* Effect.forkChild(mutex.run("a", note("second")))
    yield* mutex.run("b", note("other"))
    yield* Deferred.succeed(hold, undefined)
    yield* Fiber.join(first)
    yield* Fiber.join(second)
    expect(order).toEqual(["other", "first", "second"])
    expect(mutex.size()).toBe(0)
  })
)

it.effect("lets a job pass only after every earlier overlapping one has left", () =>
  Effect.gen(function* () {
    const lane = MakeLane()
    const at = (prefix: string) => [{ place: "photo", prefix }]
    const parent = lane.join(at("trip/"))
    const child = lane.join(at("trip/a/"))
    const beside = lane.join(at("work/"))
    const elsewhere = lane.join([{ place: "other", prefix: "trip/" }])
    yield* parent.ready
    yield* beside.ready
    yield* elsewhere.ready
    const waiting = yield* Effect.forkChild(child.ready)
    yield* Effect.yieldNow
    expect(waiting.pollUnsafe()).toBeUndefined()
    yield* parent.leave
    yield* Fiber.join(waiting)
    yield* child.leave
    yield* child.leave
    // Nothing is left on this path, so a later job starts at once.
    yield* lane.join(at("trip/a/b")).ready
  })
)

it.effect("a finish waits for what is still needed and cuts copies of what is there, a drop cuts everything", () =>
  Effect.gen(function* () {
    const turn = Effect.repeat(Effect.yieldNow, { times: 20 })
    for (const kind of [Ending.FINISH, Ending.DROP]) {
      const flight = MakeFlight()
      const open = yield* Deferred.make<string>()
      let stored = false
      const needed = yield* Effect.forkChild(flight.join(() => stored, Deferred.await(open)))
      const spare = yield* Effect.forkChild(flight.join(() => true, Effect.never))
      yield* turn
      const order: string[] = []
      const command = yield* Effect.forkChild(
        flight.end(kind, flight.alone(Effect.sync(() => void order.push("command"))))
      )
      yield* turn
      expect(yield* Fiber.join(spare)).toEqual(Option.none())
      expect(order).toEqual(kind === Ending.DROP ? ["command"] : [])
      if (kind === Ending.FINISH) yield* Deferred.succeed(open, "bytes")
      const bytes = kind === Ending.FINISH ? Option.some("bytes") : Option.none()
      expect(yield* Fiber.join(needed)).toEqual(bytes)
      yield* Fiber.join(command)
      // The command is over, so requests are welcome again.
      stored = true
      expect(yield* flight.join(() => stored, Effect.succeed(1))).toEqual(Option.some(1))
    }
  })
)

it.effect("a request that becomes useless is let go at the next look, and new ones do not overtake a command", () =>
  Effect.gen(function* () {
    const turn = Effect.repeat(Effect.yieldNow, { times: 20 })
    const flight = MakeFlight()
    const order: string[] = []
    let stored = false
    const copy = yield* Effect.forkChild(flight.join(() => stored, Effect.never))
    yield* turn
    const command = yield* Effect.forkChild(
      flight.end(Ending.FINISH, flight.alone(Effect.sync(() => void order.push("command"))))
    )
    yield* turn
    const late = yield* Effect.forkChild(
      flight.join(
        () => false,
        Effect.sync(() => void order.push("late"))
      )
    )
    yield* turn
    expect(order).toEqual([])
    stored = true
    yield* flight.review
    yield* Fiber.join(command)
    yield* Fiber.join(late)
    expect(yield* Fiber.join(copy)).toEqual(Option.none())
    expect(order).toEqual(["command", "late"])
  })
)
