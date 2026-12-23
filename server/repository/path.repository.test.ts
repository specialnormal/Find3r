import { expect, it } from "@effect/vitest"
import { Effect, Layer, Stream } from "effect"

import { DiskMemoryLayer } from "../adapter/disk.memory.adapter"
import { DiskReason } from "../entity/disk.entity"
import { PathAbsentLayer, PathLayer, PathRepository } from "./path.repository"

it.effect("reaches the disk on the Mac", () =>
  Effect.gen(function* () {
    const path = yield* PathRepository
    const directory = yield* path.temporary
    yield* path.save({ directory, name: "a", size: 0, replace: null }, Stream.empty)
    expect(yield* path.exist(directory, ["a"])).toHaveLength(1)
  }).pipe(Effect.scoped, Effect.provide(Layer.provide(PathLayer, DiskMemoryLayer)))
)

it.effect("denies every path on the web server", () =>
  Effect.gen(function* () {
    const path = yield* PathRepository
    const file = { path: "/etc/passwd", name: "passwd", folder: false, size: 1, modifiedEpoch: 0 }
    const save = { directory: "/etc", name: "a", size: 0, replace: null }
    const error = yield* Effect.all([
      Effect.flip(Stream.runDrain(path.walk("/etc"))),
      Effect.flip(Stream.runDrain(path.read(file, { start: 0, end: 0 }))),
      Effect.flip(path.exist("/etc", ["passwd"])),
      Effect.flip(path.save(save, Stream.empty)),
      Effect.flip(path.child("/etc")),
      Effect.flip(path.free("/etc")),
      Effect.flip(path.makeFolder("/etc", "a")),
      Effect.flip(path.digest(file)),
      Effect.flip(path.move(file, { directory: "/etc", name: "a" })),
      Effect.flip(path.remove(file)),
      Effect.flip(path.temporary)
    ])
    expect(new Set(error.map(({ reason }) => reason))).toEqual(new Set([DiskReason.DENIED]))
    expect(path.collide(["a", "A"])).toEqual([])
  }).pipe(Effect.scoped, Effect.provide(PathAbsentLayer))
)
