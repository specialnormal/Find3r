import { expect, it } from "@effect/vitest"
import { Deferred, Effect, Fiber, Option, type Layer } from "effect"
import { TestClock } from "effect/testing"
import { describe } from "vitest"

import { File, FileReason } from "./file.adapter"
import { RefusalOf } from "./refusal.suite.adapter"

/** What every `File` implementation must do. The layer must start on an empty data directory. */
export const FileSuite = <E>(name: string, layer: Layer.Layer<File, E>) =>
  describe(`${name} file`, () => {
    it.effect("writes, replaces, appends, lists and removes", () =>
      Effect.gen(function* () {
        const file = yield* File
        expect(yield* file.read("remote/a.json")).toEqual(Option.none())
        expect(yield* file.list("remote")).toEqual([])
        yield* file.write("remote/b.json", "ก")
        yield* file.write("remote/a.json", "1")
        yield* file.write("remote/a.json", "2")
        yield* file.append("job/a.ndjson", "x\n")
        yield* file.append("job/a.ndjson", "y\n")
        expect(yield* file.list("remote")).toEqual(["a.json", "b.json"])
        expect(yield* file.read("remote/a.json")).toEqual(Option.some("2"))
        expect(yield* file.read("remote/b.json")).toEqual(Option.some("ก"))
        expect(yield* file.read("job/a.ndjson")).toEqual(Option.some("x\ny\n"))
        expect(yield* file.modified("absent")).toEqual(Option.none())
        expect(Option.isSome(yield* file.modified("remote/a.json"))).toBe(true)
        yield* file.remove("remote/a.json")
        yield* file.remove("remote/a.json")
        expect(yield* file.list("remote")).toEqual(["b.json"])
      }).pipe(Effect.provide(layer))
    )

    it.effect("creates a file once", () =>
      Effect.gen(function* () {
        const file = yield* File
        yield* file.create("master.key", "first")
        expect((yield* RefusalOf(file.create("master.key", "second"))).reason).toBe(FileReason.EXISTS)
        expect(yield* file.read("master.key")).toEqual(Option.some("first"))
        yield* file.create("empty", "")
        expect(yield* file.read("empty")).toEqual(Option.some(""))
        expect((yield* RefusalOf(file.create("empty", ""))).reason).toBe(FileReason.EXISTS)
      }).pipe(Effect.provide(layer))
    )

    it.effect("refuses names outside the data directory", () =>
      Effect.gen(function* () {
        const file = yield* File
        for (const bad of ["../a", "/etc/passwd", "a/../../b", "", "a//b"]) {
          expect((yield* RefusalOf(file.read(bad))).reason).toBe(FileReason.NAME)
          expect((yield* RefusalOf(file.write(bad, ""))).reason).toBe(FileReason.NAME)
        }
      }).pipe(Effect.provide(layer))
    )

    it.effect("lets one holder lock the directory at a time", () =>
      Effect.gen(function* () {
        const file = yield* File
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* file.lock
            expect((yield* RefusalOf(Effect.scoped(file.lock))).reason).toBe(FileReason.LOCKED)
          })
        )
        yield* Effect.scoped(file.lock)
      }).pipe(Effect.provide(layer))
    )

    it.effect("lets the next holder wait for one that has left", () =>
      Effect.gen(function* () {
        const file = yield* File
        const step: string[] = []
        const ready = yield* Deferred.make<void>()
        const old = yield* Effect.scoped(
          Effect.gen(function* () {
            yield* file.lock
            yield* file.leave
            yield* Deferred.succeed(ready, undefined)
            yield* Effect.sleep("300 millis")
            step.push("over")
          })
        ).pipe(Effect.forkChild)
        yield* Effect.raceFirst(Deferred.await(ready), Fiber.join(old))
        yield* Effect.scoped(
          Effect.andThen(
            file.lock,
            Effect.sync(() => step.push("next"))
          )
        )
        yield* Fiber.join(old)
        expect(step).toEqual(["over", "next"])
      }).pipe(TestClock.withLive, Effect.provide(layer))
    )

    it.effect("lets the next holder in as soon as one that is about to end hears of it", () =>
      Effect.gen(function* () {
        const file = yield* File
        const step: string[] = []
        const ready = yield* Deferred.make<void>()
        const old = yield* Effect.scoped(
          Effect.gen(function* () {
            yield* file.lock
            const asked = yield* Effect.forkChild(file.wanted)
            // Its own look at the lock must not pass for a wish.
            yield* Effect.sleep("300 millis")
            expect(asked.pollUnsafe()).toBeUndefined()
            step.push("offered")
            yield* Deferred.succeed(ready, undefined)
            yield* Fiber.join(asked)
            step.push("asked")
          })
        ).pipe(Effect.forkChild)
        yield* Effect.raceFirst(Deferred.await(ready), Fiber.join(old))
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* file.lock
            step.push("next")
            expect((yield* RefusalOf(Effect.scoped(file.lock))).reason).toBe(FileReason.LOCKED)
          })
        )
        yield* Fiber.join(old)
        expect(step).toEqual(["offered", "asked", "next"])
      }).pipe(TestClock.withLive, Effect.provide(layer))
    )
  })
