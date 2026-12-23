import { DateTime, Effect } from "effect"

import type { Moment } from "@/shared/dto/time.dto"

/**
 * The only place a date becomes text. The entrypoint provides the zone once with
 * `DateTime.layerCurrentZoneNamed(TZ)`, so every label in the app agrees.
 */
export const ToMoment = Effect.fnUntraced(function* (epoch: number) {
  const zoned = yield* DateTime.setZoneCurrent(DateTime.makeUnsafe(epoch))
  const moment: Moment = {
    epoch,
    label: DateTime.format(zoned, { locale: "en-GB", dateStyle: "medium", timeStyle: "short" })
  }
  return moment
})
