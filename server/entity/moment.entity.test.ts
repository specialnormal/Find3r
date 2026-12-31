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

it.effect("formats day boundaries, DST boundaries and fixed offsets", () =>
  Effect.gen(function* () {
    const bangkok = DateTime.layerCurrentZoneNamed("Asia/Bangkok")
    const newYork = DateTime.layerCurrentZoneNamed("America/New_York")
    const london = DateTime.layerCurrentZoneNamed("Europe/London")
    const off = DateTime.layerCurrentZoneOffset(5 * 3_600_000 + 30 * 60_000)
    const cases = [
      { layer: bangkok, at: Date.UTC(2026, 11, 31, 23, 30), label: "1 Jan 2027, 06:30" },
      { layer: newYork, at: Date.UTC(2026, 2, 8, 6, 30), label: "8 Mar 2026, 01:30" },
      { layer: newYork, at: Date.UTC(2026, 2, 8, 7, 30), label: "8 Mar 2026, 03:30" },
      { layer: newYork, at: Date.UTC(2026, 10, 1, 5, 30), label: "1 Nov 2026, 01:30" },
      { layer: newYork, at: Date.UTC(2026, 10, 1, 6, 30), label: "1 Nov 2026, 01:30" },
      { layer: london, at: Date.UTC(2026, 2, 29, 0, 30), label: "29 Mar 2026, 00:30" },
      { layer: london, at: Date.UTC(2026, 2, 29, 1, 30), label: "29 Mar 2026, 02:30" },
      { layer: london, at: Date.UTC(2026, 9, 25, 0, 30), label: "25 Oct 2026, 01:30" },
      { layer: london, at: Date.UTC(2026, 9, 25, 1, 30), label: "25 Oct 2026, 01:30" },
      { layer: off, at: epoch, label: "22 Dec 2026, 23:35" }
    ]
    for (const item of cases) {
      expect(yield* ToMoment(item.at).pipe(Effect.provide(item.layer))).toEqual({ epoch: item.at, label: item.label })
    }
  })
)

it.effect("keeps separate labels for different zones and repeated calls", () =>
  Effect.gen(function* () {
    const zones = [
      { name: "Asia/Bangkok", label: "23 Dec 2026, 01:05" },
      { name: "UTC", label: "22 Dec 2026, 18:05" },
      { name: "America/New_York", label: "22 Dec 2026, 13:05" }
    ]
    for (let round = 0; round < 3; round++) {
      for (const zone of zones) {
        const moment = yield* ToMoment(epoch).pipe(Effect.provide(DateTime.layerCurrentZoneNamed(zone.name)))
        expect(moment).toEqual({ epoch, label: zone.label })
      }
    }
  })
)

it.effect("remains correct after many zones exceed the formatter cache", () =>
  Effect.gen(function* () {
    const at = Date.UTC(2026, 5, 15, 12, 0)
    const reference = new Intl.DateTimeFormat("en-GB", {
      dateStyle: "medium",
      timeStyle: "short",
      timeZone: "UTC"
    })
    for (let index = 0; index < 150; index++) {
      const minutes = (index % 241) - 120
      const moment = yield* ToMoment(at).pipe(Effect.provide(DateTime.layerCurrentZoneOffset(minutes * 60_000)))
      expect(moment.label).toBe(reference.format(new Date(at + minutes * 60_000)))
    }
  })
)

it.effect("reuses one formatter for repeated calls in the same zone", () =>
  Effect.gen(function* () {
    const layer = DateTime.layerCurrentZoneNamed("Europe/Paris")
    const expected = "22 Dec 2026, 19:05"
    // Warm the zone itself so only the formatter created by ToMoment is counted.
    expect(yield* ToMoment(epoch).pipe(Effect.provide(layer))).toEqual({ epoch, label: expected })
    const original = Intl.DateTimeFormat
    let created = 0
    Intl.DateTimeFormat = new Proxy(original, {
      construct(target, args) {
        created++
        return Reflect.construct(target, args)
      }
    })
    try {
      const times = Array.from({ length: 20 }, () => epoch)
      for (const at of times) {
        expect(yield* ToMoment(at).pipe(Effect.provide(layer))).toEqual({ epoch: at, label: expected })
      }
      expect(created).toBe(0)
    } finally {
      Intl.DateTimeFormat = original
    }
  })
)

it.effect("falls back to an adjusted UTC date when the runtime rejects an offset zone", () =>
  Effect.gen(function* () {
    const original = Intl.DateTimeFormat
    let rejections = 0
    Intl.DateTimeFormat = new Proxy(original, {
      construct(target, args) {
        const zone: unknown = args[1]?.timeZone
        if (typeof zone === "string" && (zone.startsWith("+") || zone.startsWith("-"))) {
          rejections++
          throw new RangeError(`unsupported time zone ${zone}`)
        }
        return Reflect.construct(target, args)
      }
    })
    try {
      const at = Date.UTC(2026, 11, 22, 18, 5)
      const offset = 4 * 3_600_000 + 45 * 60_000
      const moment = yield* ToMoment(at).pipe(Effect.provide(DateTime.layerCurrentZoneOffset(offset)))
      expect(rejections).toBe(1)
      expect(moment).toEqual({ epoch: at, label: "22 Dec 2026, 22:50" })
    } finally {
      Intl.DateTimeFormat = original
    }
  })
)
