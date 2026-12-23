import { expect, it } from "@effect/vitest"
import { Effect, Layer, Option } from "effect"

import { DataPath } from "@/shared/config/app.config"
import { StateReason } from "@/shared/config/error.config"
import { LookDefault } from "@/shared/config/look.config"

import { FileMemory, FileMemoryLayer } from "../adapter/file.memory.adapter"
import { DeskLayer, DeskRepository } from "./desk.repository"
import { DeskRepositorySuite, SampleDesk } from "./desk.suite.repository"

const layer = DeskLayer.pipe(Layer.provideMerge(FileMemoryLayer))

DeskRepositorySuite("file", layer)

it.effect("keeps every part it can read and leaves the others at their default", () =>
  Effect.gen(function* () {
    const [desk, memory] = [yield* DeskRepository, yield* FileMemory]
    const read = (text: string) => Effect.andThen(memory.plant(DataPath.DESK, text), desk.recall)
    for (const text of ["", "{", "[]", "null", "7"]) expect(yield* read(text)).toEqual(Option.none())
    expect(yield* read("{}")).toEqual(Option.some({ place: null, look: LookDefault }))
    // A newer version may know more views than this one.
    const newer = { place: SampleDesk.place, look: { ...SampleDesk.look, view: "timeline", iconSize: 7 }, extra: 1 }
    expect(yield* read(JSON.stringify(newer))).toEqual(
      Option.some({
        ...SampleDesk,
        look: { ...SampleDesk.look, view: LookDefault.view, iconSize: LookDefault.iconSize }
      })
    )
    const lost = { place: { _tag: "Folder", location: "?" }, look: { ...SampleDesk.look } }
    expect(yield* read(JSON.stringify(lost))).toEqual(Option.some({ ...SampleDesk, place: null }))
  }).pipe(Effect.provide(layer))
)

it.effect("says so when the disk refuses", () =>
  Effect.gen(function* () {
    const [desk, memory] = [yield* DeskRepository, yield* FileMemory]
    yield* memory.failAfter(0)
    expect((yield* Effect.flip(desk.save(SampleDesk))).reason).toBe(StateReason.WRITE)
  }).pipe(Effect.provide(layer))
)
