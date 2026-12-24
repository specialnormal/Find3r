import { expect, it } from "@effect/vitest"
import { Exit } from "effect"

import { StateReason } from "@/shared/config/error.config"
import { StartCode } from "@/shared/config/start.config"
import { StateError } from "@/shared/dto/error.dto"

import { StartCodeOf } from "./start.usecase"

const state = (reason: StateReason) => Exit.fail(new StateError({ reason, detail: "" }))

it("tells a failed start apart that the user can do something about", () => {
  // These two come from the layers below. `cmd/start.bun.test.ts` meets the real ones.
  expect(StartCodeOf(Exit.fail({ _tag: "FileError", reason: "locked" }))).toBe(StartCode.LOCKED)
  for (const reason of [StateReason.KEY_MISSING, StateReason.KEY_WRONG, StateReason.KEY_INVALID]) {
    expect(StartCodeOf(state(reason))).toBe(StartCode.KEY)
  }
  expect(StartCodeOf(Exit.fail({ _tag: "StoreError", reason: "newer" }))).toBe(StartCode.NEWER)
  expect([StateReason.READ, StateReason.CORRUPT, StateReason.KEY_UNAVAILABLE].map(state).map(StartCodeOf)).toEqual([
    undefined,
    undefined,
    undefined
  ])
  const other = [Exit.void, Exit.interrupt(1), Exit.die(new Error("no")), Exit.fail({ reason: "locked" })]
  expect(other.map(StartCodeOf)).toEqual(other.map(() => undefined))
})
