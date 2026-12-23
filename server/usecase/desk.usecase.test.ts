import { expect, it } from "@effect/vitest"
import { Effect, Layer } from "effect"

import { StateReason } from "@/shared/config/error.config"
import { LookDefault } from "@/shared/config/look.config"
import { StateError } from "@/shared/dto/error.dto"

import { DeskMemoryFrom, DeskMemoryLayer, type DeskMemoryOption } from "../repository/desk.memory.repository"
import { DeskUsecase, DeskUsecaseLayer } from "./desk.usecase"

const fresh = { place: null, look: LookDefault }
const layer = (option: DeskMemoryOption) => DeskUsecaseLayer.pipe(Layer.provide(DeskMemoryFrom(option)))

it.effect("starts with the defaults and then brings back the last window", () =>
  Effect.gen(function* () {
    const desk = yield* DeskUsecase
    expect(yield* desk.recall(undefined)).toEqual(fresh)
    const next = { place: null, look: { ...LookDefault, view: "gallery" } } as const
    yield* Effect.all([desk.save(fresh), desk.save(next)], { concurrency: "unbounded" })
    expect(yield* desk.recall(undefined)).toEqual(next)
  }).pipe(Effect.provide(DeskUsecaseLayer.pipe(Layer.provide(DeskMemoryLayer))))
)

it.effect("opens a window with the defaults when the disk cannot be read", () =>
  Effect.gen(function* () {
    expect(yield* (yield* DeskUsecase).recall(undefined)).toEqual(fresh)
  }).pipe(Effect.provide(layer({ failure: new StateError({ reason: StateReason.READ, detail: "read desk.json" }) })))
)
