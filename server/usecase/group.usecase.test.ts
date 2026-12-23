import { expect, it } from "@effect/vitest"
import { DateTime, Effect } from "effect"

import { type GroupField, ListingLimit, SortField, SortOrder } from "@/shared/config/listing.config"

import { GroupIndex, MidnightAfter, type GroupEntry } from "./group.usecase"
import { NaturalKey } from "./order.usecase"

const zoneOf = (name: string) => DateTime.zoneMakeNamedUnsafe(name)
const bangkok = zoneOf("Asia/Bangkok")
/** Local wall-clock time as an epoch. */
const local = (text: string, zone = bangkok) =>
  DateTime.toEpochMillis(DateTime.makeZonedUnsafe(text, { timeZone: zone, adjustForTimeZone: true }))

const file = (name: string, size = 1, epoch = 0): GroupEntry => ({
  name,
  order: NaturalKey(name),
  folder: false,
  size,
  epoch
})
const folder = (name: string): GroupEntry => ({ ...file(name, 0), folder: true })

interface Ask {
  readonly group: GroupField
  readonly field?: SortField
  readonly order?: SortOrder
  readonly now?: number
  readonly zone?: DateTime.TimeZone
}
const name = { field: SortField.NAME, order: SortOrder.ASCENDING }
/** Groups the entries in the order they are written, and answers with the names under each label. */
const under = Effect.fnUntraced(function* (entry: ReadonlyArray<GroupEntry>, ask: Ask) {
  const index = Uint32Array.from(entry, (_, at) => at)
  const { now = 0, zone = bangkok, ...arrangement } = { ...name, ...ask }
  const found = yield* GroupIndex(index, entry, { ...arrangement, filter: "" }, now, zone)
  let from = 0
  const part = found.group.map(({ count, label }) => {
    const inside = Array.from(found.order.subarray(from, from + count), (at) => entry[at]?.name)
    from += count
    return [label, ...inside]
  })
  expect(from).toBe(entry.length)
  return part
})
const labelOf = (entry: ReadonlyArray<GroupEntry>, ask: Ask) =>
  Effect.map(under(entry, ask), (part) => part.map(([label]) => label))

it.effect("puts names under their first letter, folders first and without empty groups", () =>
  Effect.gen(function* () {
    const entry = ["zeta", "Éclair", "apple", "Avocado", "2024", "007", "_draft", "", "เกม", "กา", "ฤดู", "ขวด", "😀"]
    expect(yield* under([folder("work"), folder("2025"), ...entry.map((one) => file(one))], { group: "name" })).toEqual(
      [
        ["Folders", "work", "2025"],
        ["0-9", "2024", "007"],
        ["A", "apple", "Avocado"],
        ["E", "Éclair"],
        ["Z", "zeta"],
        // The leading vowel is written first and read after its consonant.
        ["ก", "เกม", "กา"],
        ["ข", "ขวด"],
        ["Other", "_draft", "", "ฤดู", "😀"]
      ]
    )
  })
)

it.effect("never needs more groups than one listing may have", () =>
  Effect.gen(function* () {
    const letter = Array.from({ length: 0x250 }, (_, code) => file(String.fromCharCode(code)))
    const thai = Array.from({ length: 0x80 }, (_, code) => file(String.fromCharCode(0xe00 + code)))
    const day = Array.from({ length: 15_000 }, (_, at) => file(`${at}`, 1, at * 86_400_000))
    const by = (group: GroupField) =>
      Effect.map(
        labelOf([folder("a"), ...letter, ...thai, ...day], { group, now: day.length * 86_400_000 }),
        (label) => {
          expect(new Set(label).size).toBe(label.length)
          return label.length
        }
      )
    expect(yield* by("name")).toBe(1 + 1 + 26 + 44 + 1)
    expect(yield* by("modified")).toBeLessThanOrEqual(ListingLimit.GROUP)
  })
)

it.effect("groups kinds in the listed order", () =>
  Effect.gen(function* () {
    const entry = ["a.zip", "b.ts", "README", "c.pdf", "d.flac", "e.mkv", "f.heic", "g.xyz", "h.docx", "i.csv"]
    expect(
      yield* under(
        entry.map((one) => file(one)),
        { group: "kind" }
      )
    ).toEqual([
      ["Images", "f.heic"],
      ["Movies", "e.mkv"],
      ["Audio", "d.flac"],
      ["PDF Documents", "c.pdf"],
      ["Documents", "README", "h.docx"],
      ["Code and Data", "b.ts", "i.csv"],
      ["Archives", "a.zip"],
      ["Other", "g.xyz"]
    ])
  })
)

it.effect("takes the lower bound of a size into its group", () =>
  Effect.gen(function* () {
    const size = [0, 1, 99_999, 100_000, 999_999, 1e6, 1e7 - 1, 1e7, 1e8 - 1, 1e8, 1e9 - 1, 1e9, 5e12]
    const entry = size.map((one) => file(String(one), one))
    expect(yield* under(entry, { group: "size" })).toEqual([
      ["1 GB or more", "1000000000", "5000000000000"],
      ["100 MB to 1 GB", "100000000", "999999999"],
      ["10 to 100 MB", "10000000", "99999999"],
      ["1 to 10 MB", "1000000", "9999999"],
      ["100 KB to 1 MB", "100000", "999999"],
      ["Under 100 KB", "1", "99999"],
      ["Zero bytes", "0"]
    ])
  })
)

it.effect("counts days in the server's zone", () =>
  Effect.gen(function* () {
    const now = local("2026-05-20T10:00")
    const on = (text: string) => file(text, 1, local(text))
    const entry = [
      "2026-05-21T00:00",
      "2026-05-20T23:59",
      "2026-05-20T00:00",
      "2026-05-19T23:59",
      "2026-05-19T00:00",
      "2026-05-18T23:59",
      "2026-05-13T00:00",
      "2026-05-12T23:59",
      "2026-04-20T00:00",
      "2026-04-19T23:59",
      "2026-02-28T12:00",
      "2026-01-01T00:00",
      "2025-12-31T23:59",
      "2006-01-01T00:00",
      "2005-12-31T23:59"
    ].map(on)
    expect(yield* under([folder("a"), ...entry], { group: "modified", now })).toEqual([
      ["Folders", "a"],
      ["Future", "2026-05-21T00:00"],
      ["Today", "2026-05-20T23:59", "2026-05-20T00:00"],
      ["Yesterday", "2026-05-19T23:59", "2026-05-19T00:00"],
      ["Previous 7 Days", "2026-05-18T23:59", "2026-05-13T00:00"],
      ["Previous 30 Days", "2026-05-12T23:59", "2026-04-20T00:00"],
      ["April", "2026-04-19T23:59"],
      ["February", "2026-02-28T12:00"],
      ["January", "2026-01-01T00:00"],
      ["2025", "2025-12-31T23:59"],
      ["2006", "2006-01-01T00:00"],
      ["Earlier", "2005-12-31T23:59"]
    ])
    // The same moments are other days elsewhere.
    expect(yield* labelOf(entry.slice(1, 3), { group: "modified", now, zone: zoneOf("America/New_York") })).toEqual([
      "Future",
      "Today"
    ])
  })
)

it.effect("leaves out months and years that the days before today already cover", () =>
  Effect.gen(function* () {
    const now = local("2026-01-10T10:00")
    const entry = ["2026-01-02T00:00", "2025-12-12T00:00", "2025-12-10T00:00"].map((text) => file(text, 1, local(text)))
    expect(yield* labelOf(entry, { group: "modified", now })).toEqual(["Previous 30 Days", "2025"])
  })
)

it.effect("keeps to local midnight on days that are longer, shorter or start late", () =>
  Effect.gen(function* () {
    const york = zoneOf("America/New_York")
    // The clock went forward on 8 March 2026 and back on 1 November.
    for (const [now, yesterday, before] of [
      ["2026-03-09T12:00", "2026-03-08T00:00", "2026-03-07T23:59"],
      ["2026-11-02T12:00", "2026-11-01T00:00", "2026-10-31T23:59"]
    ] as const) {
      const entry = [yesterday, before].map((text) => file(text, 1, local(text, york)))
      const ask = { group: "modified", now: local(now, york), zone: york } as const
      expect(yield* labelOf(entry, ask)).toEqual(["Yesterday", "Previous 7 Days"])
    }
    expect(MidnightAfter(local("2026-03-08T00:30", york), york)).toBe(local("2026-03-09T00:00", york))
    expect(MidnightAfter(local("2026-05-20T00:00"), bangkok)).toBe(local("2026-05-21T00:00"))
    // Cairo's clocks went from midnight straight to one o'clock on 24 April 2026.
    const cairo = zoneOf("Africa/Cairo")
    const late = MidnightAfter(local("2026-04-23T12:00", cairo), cairo)
    expect(late).toBe(DateTime.toEpochMillis(DateTime.makeUnsafe("2026-04-23T22:00:00Z")))
  })
)

it.effect("reverses the groups with their own field and leaves folders first", () =>
  Effect.gen(function* () {
    const entry = [folder("x"), file("b.pdf", 5), file("a.txt", 2_000_000)]
    const label = (group: GroupField, field: SortField, order: SortOrder) => labelOf(entry, { group, field, order })
    const [up, down] = [SortOrder.ASCENDING, SortOrder.DESCENDING]
    expect(yield* label("name", "name", up)).toEqual(["Folders", "A", "B"])
    expect(yield* label("name", "name", down)).toEqual(["Folders", "B", "A"])
    expect(yield* label("kind", "kind", down)).toEqual(["Folders", "Documents", "PDF Documents"])
    // Largest and newest first is where these two start.
    expect(yield* label("size", "size", down)).toEqual(["Folders", "1 to 10 MB", "Under 100 KB"])
    expect(yield* label("size", "size", up)).toEqual(["Folders", "Under 100 KB", "1 to 10 MB"])
    // Another field sorts inside the groups and never moves them.
    expect(yield* label("size", "name", up)).toEqual(["Folders", "1 to 10 MB", "Under 100 KB"])
    expect(yield* label("size", "name", down)).toEqual(["Folders", "1 to 10 MB", "Under 100 KB"])
  })
)

it.effect("answers without groups when none are asked for", () =>
  Effect.gen(function* () {
    const order = Uint32Array.of(1, 0)
    const found = yield* GroupIndex(order, [file("a"), file("b")], { ...name, group: "none", filter: "" }, 0, bangkok)
    expect(found).toEqual({ order, group: [], until: Number.POSITIVE_INFINITY })
  })
)
