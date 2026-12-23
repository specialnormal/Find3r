import { expect, it } from "@effect/vitest"
import { Cause, Effect, Exit } from "effect"

import { RefusalOf } from "./refusal.suite.adapter"

it.effect("gives the error, and says so when there is none", () =>
  Effect.gen(function* () {
    expect(yield* RefusalOf(Effect.fail("no"))).toBe("no")
    const exit = yield* Effect.exit(RefusalOf(Effect.void))
    expect(Exit.isFailure(exit) && Cause.pretty(exit.cause)).toContain("This had to fail, but it gave undefined.")
  })
)
