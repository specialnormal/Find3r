import { expect, it } from "@effect/vitest"
import { Effect, Option } from "effect"
import { TestClock } from "effect/testing"

import { ObjectKey } from "@/shared/dto/key.dto"
import { ManifestId } from "@/shared/dto/listing.dto"

import { MakeManifest } from "./manifest.usecase"

const [first, second] = [ManifestId.make(crypto.randomUUID()), ManifestId.make(crypto.randomUUID())]
const key = [ObjectKey.make("a")]

it.effect("lets go of the keys nobody used for a while, without being asked for anything", () =>
  Effect.gen(function* () {
    const manifest = yield* MakeManifest
    yield* manifest.keep(first, key)
    yield* manifest.keep(second, key)
    yield* TestClock.adjust("14 minutes")
    expect(yield* manifest.take(first)).toEqual(Option.some(key))
    yield* TestClock.adjust("4 minutes")
    expect([manifest.count(), yield* manifest.take(second)]).toEqual([1, Option.none()])
    yield* TestClock.adjust("15 minutes")
    expect(manifest.count()).toBe(0)
    // The same again after a rest.
    yield* manifest.keep(first, key)
    yield* manifest.keep(second, key)
    yield* manifest.drop(first)
    expect(manifest.count()).toBe(1)
    yield* TestClock.adjust("19 minutes")
    expect(manifest.count()).toBe(0)
  }).pipe(Effect.scoped)
)
