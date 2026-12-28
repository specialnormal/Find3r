import { expect, it } from "@effect/vitest"
import { Effect, Fiber, Option } from "effect"
import { TestClock } from "effect/testing"

import { File, FileReason } from "./file.adapter"
import { FileMemory, FileMemoryFrom, FileMemoryLayer } from "./file.memory.adapter"
import { FileSuite } from "./file.suite.adapter"

FileSuite("memory", FileMemoryLayer)

it.effect("keeps its content for the next process", () =>
  Effect.gen(function* () {
    const layer = FileMemoryFrom(new Map())
    yield* Effect.flatMap(File, (file) => file.write("a", "1")).pipe(Effect.provide(layer))
    const next = yield* Effect.flatMap(File, (file) => file.read("a")).pipe(Effect.provide(layer))
    expect(next).toEqual(Option.some("1"))
  })
)

it.effect("fails writes on request and keeps the old content", () =>
  Effect.gen(function* () {
    const [file, memory] = [yield* File, yield* FileMemory]
    yield* memory.plant("a", "old")
    yield* memory.failAfter(1)
    yield* file.write("b", "1")
    expect((yield* Effect.flip(file.write("a", "new"))).reason).toBe(FileReason.WRITE)
    expect(yield* memory.content).toEqual({ a: "old", b: "1" })
    yield* memory.heal
    yield* file.write("a", "new")
  }).pipe(Effect.provide(FileMemoryLayer))
)

it.effect("gives up on a holder that has left and does not end", () =>
  Effect.gen(function* () {
    const file = yield* File
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* file.lock
        yield* file.leave
        const next = yield* Effect.scoped(file.lock).pipe(Effect.flip, Effect.forkChild)
        yield* TestClock.adjust("8 seconds")
        expect(next.pollUnsafe()).toBeUndefined()
        yield* TestClock.adjust("2 seconds")
        expect((yield* Fiber.join(next)).reason).toBe(FileReason.LOCKED)
      })
    )
    yield* Effect.scoped(file.lock)
  }).pipe(Effect.provide(FileMemoryLayer))
)
