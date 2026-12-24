import { Cause, Exit, Schema } from "effect"

import { StateReason } from "@/shared/config/error.config"
import { StartCode } from "@/shared/config/start.config"

const code: ReadonlyMap<string, StartCode> = new Map<string, StartCode>([
  [StateReason.LOCKED, StartCode.LOCKED],
  [StateReason.KEY_MISSING, StartCode.KEY],
  [StateReason.KEY_WRONG, StartCode.KEY],
  [StateReason.KEY_INVALID, StartCode.KEY],
  [StateReason.NEWER, StartCode.NEWER]
])

/** A start fails in the layers as well as in the usecases. Both use the same words for these reasons. */
const Known = Schema.Struct({
  _tag: Schema.Enum({ STATE: "StateError", FILE: "FileError", STORE: "StoreError" }),
  reason: Schema.String
})
const isKnown = Schema.is(Known)

/** What the helper ends with, or nothing when there is nothing to tell the window. */
export const StartCodeOf = (exit: Exit.Exit<unknown, unknown>): StartCode | undefined => {
  if (Exit.isSuccess(exit)) return undefined
  const error = Cause.squash(exit.cause)
  return isKnown(error) ? code.get(error.reason) : undefined
}
