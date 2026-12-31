import { DateTime, Effect } from "effect"

import type { Moment } from "@/shared/dto/time.dto"

/** Enough for every configured zone, while arbitrary fixed offsets cannot grow memory without limit. */
const FormatterLimit = 64

interface CachedFormatter {
  readonly adjusted: boolean
  readonly formatter: Intl.DateTimeFormat
}

const formatters = new Map<string, CachedFormatter>()

const formatterFor = (zone: string): CachedFormatter => {
  const cached = formatters.get(zone)
  if (cached !== undefined) return cached
  let entry: CachedFormatter
  try {
    entry = {
      adjusted: false,
      formatter: new Intl.DateTimeFormat("en-GB", {
        dateStyle: "medium",
        timeStyle: "short",
        timeZone: zone
      })
    }
  } catch {
    // Runtimes without fixed-offset support format the adjusted date in UTC, as `DateTime.format` does.
    entry = {
      adjusted: true,
      formatter: new Intl.DateTimeFormat("en-GB", {
        dateStyle: "medium",
        timeStyle: "short",
        timeZone: "UTC"
      })
    }
  }
  if (formatters.size >= FormatterLimit) formatters.clear()
  formatters.set(zone, entry)
  return entry
}

/** Formats an epoch in a known zone without effect overhead, for callers that format many rows. */
export const FormatMoment = (zone: DateTime.TimeZone, epoch: number): Moment => {
  const { adjusted, formatter } = formatterFor(DateTime.zoneToString(zone))
  if (!adjusted) {
    return { epoch, label: DateTime.formatIntl(DateTime.makeUnsafe(epoch), formatter) }
  }
  const zoned = DateTime.setZone(DateTime.makeUnsafe(epoch), zone)
  return { epoch, label: DateTime.formatIntl(DateTime.makeUnsafe(DateTime.toDate(zoned)), formatter) }
}

/**
 * The only place a date becomes text. The entrypoint provides the zone once with
 * `DateTime.layerCurrentZoneNamed(TZ)`, so every label in the app agrees.
 */
export const ToMoment = (epoch: number) => Effect.map(DateTime.CurrentTimeZone, (zone) => FormatMoment(zone, epoch))
