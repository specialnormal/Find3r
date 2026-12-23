import { expect, it } from "@effect/vitest"
import { DateTime, Effect } from "effect"

import { ToMoment } from "./moment.entity"

const epoch = Date.UTC(2026, 11, 22, 18, 5)

it.effect("formats one instant in the server's zone", () =>
  Effect.gen(function* () {
    const bangkok = ToMoment(epoch).pipe(Effect.provide(DateTime.layerCurrentZoneNamed("Asia/Bangkok")))
    const utc = ToMoment(epoch).pipe(Effect.provide(DateTime.layerCurrentZoneNamed("UTC")))
    expect(yield* bangkok).toEqual({ epoch, label: "23 Dec 2026, 01:05" })
    expect(yield* utc).toEqual({ epoch, label: "22 Dec 2026, 18:05" })
  })
)
