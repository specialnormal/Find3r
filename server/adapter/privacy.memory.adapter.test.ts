import { expect, it } from "@effect/vitest"
import { Effect } from "effect"

import { Privacy, PrivacyCode, PrivacyKind } from "./privacy.adapter"
import { PrivacyMemory, PrivacyMemoryLayer } from "./privacy.memory.adapter"
import { PrivacySuite } from "./privacy.suite.adapter"

const stage = Effect.map(PrivacyMemory, ({ expose }) => ({ path: (name: string) => `/${name}`, expose }))

PrivacySuite("memory", PrivacyMemoryLayer, stage)

it.effect("leaves nothing on a disk that cannot keep others out", () =>
  Effect.gen(function* () {
    const [privacy, memory] = [yield* Privacy, yield* PrivacyMemory]
    yield* memory.expose("/old", PrivacyKind.FILE)
    yield* memory.refuse
    for (const refused of [privacy.create("/new", PrivacyKind.FILE), privacy.close("/old", PrivacyKind.FILE)]) {
      expect((yield* Effect.flip(refused)).code).toBe(PrivacyCode.OPEN)
    }
    expect((yield* Effect.flip(privacy.read("/old"))).code).toBe(PrivacyCode.OPEN)
    expect(yield* memory.path).toEqual(["/old"])
    expect(yield* privacy.isClosed("/old")).toBe(false)
  }).pipe(Effect.provide(PrivacyMemoryLayer))
)
