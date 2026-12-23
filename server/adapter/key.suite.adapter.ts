import { expect, it } from "@effect/vitest"
import { Effect, Option, Redacted, type Layer } from "effect"
import { describe } from "vitest"

import type { KeySourceName } from "@/shared/config/app.config"

import { KeyReason, KeySource } from "./key.adapter"
import { RefusalOf } from "./refusal.suite.adapter"

/** What every writable key source must do. `source` must be supported and hold no key yet. */
export const KeySuite = <E>(name: string, layer: Layer.Layer<KeySource, E>, source: KeySourceName) =>
  describe(`${name} key source`, () => {
    it.effect("creates one 32-byte key and never replaces it", () =>
      Effect.gen(function* () {
        const key = yield* KeySource
        expect(key.supported).toContain(source)
        expect(yield* key.read(source)).toEqual(Option.none())
        const created = yield* key.create(source)
        expect(Redacted.value(created)).toHaveLength(32)
        expect((yield* RefusalOf(key.create(source))).reason).toBe(KeyReason.REFUSED)
        const found = Option.getOrThrow(yield* key.read(source))
        expect(Redacted.value(found)).toEqual(Redacted.value(created))
      }).pipe(Effect.provide(layer))
    )
  })
