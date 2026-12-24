import { expect, it } from "@effect/vitest"
import { Effect, Layer } from "effect"

import { DataPath } from "@/shared/config/app.config"
import { StateReason } from "@/shared/config/error.config"

import { FileMemory, FileMemoryLayer } from "../adapter/file.memory.adapter"
import { UpdateNothing } from "../entity/update.entity"
import { UpdateLayer, UpdateRepository } from "./update.repository"

const layer = UpdateLayer.pipe(Layer.provideMerge(FileMemoryLayer))
const record = { automatic: true, asked: 7, found: { epoch: 5, version: "0.6.0", ready: true } }

it.effect("remembers the choice and what was found", () =>
  Effect.gen(function* () {
    const [memory, update] = [yield* FileMemory, yield* UpdateRepository]
    expect(yield* update.recall).toEqual(UpdateNothing)
    yield* update.save(record)
    expect(yield* update.recall).toEqual(record)
    // A text that cannot be read holds no consent.
    for (const text of ["", "{", "null", JSON.stringify({ automatic: "yes" })]) {
      yield* memory.plant(DataPath.UPDATE, text)
      expect(yield* update.recall).toEqual(UpdateNothing)
    }
    yield* memory.failAfter(0)
    expect((yield* Effect.flip(update.save(record))).reason).toBe(StateReason.WRITE)
  }).pipe(Effect.provide(layer))
)
