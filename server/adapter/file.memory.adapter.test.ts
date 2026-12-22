import { expect, it } from "@effect/vitest"
import { Effect, Option } from "effect"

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
