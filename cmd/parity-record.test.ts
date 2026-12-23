import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

import { expect, it } from "@effect/vitest"
import { Effect, Schema } from "effect"

import { FeatureGap, Platform } from "@/shared/config/feature.config"
import { GroupField, ListingPhase, SortField, SortOrder } from "@/shared/config/listing.config"

import {
  ParityFile,
  ParityFolder,
  ReportProblem,
  ScenarioFile,
  ScenarioProblem,
  World,
  type Observation,
  type Report
} from "./parity"
import { RecordParity } from "./parity-record"
import { FolderLine, LineOf, RecordWorld } from "./parity-world"

const read = (name: string): unknown => {
  const file = join(ParityFolder, name)
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null
}

it.effect("matches the files that both players read", () =>
  Effect.gen(function* () {
    // After an intended change, run `bun run parity` and review the diff.
    for (const [name, content] of Object.entries(yield* RecordParity)) expect(read(name)).toEqual(content)
  })
)

it.effect("plays every feature, and every declared gap, with scenarios that can be read back", () =>
  Effect.gen(function* () {
    const { scenario } = yield* Schema.decodeUnknownEffect(ScenarioFile)(read(ParityFile.SCENARIO))
    expect(ScenarioProblem(scenario)).toEqual([])
    const world = yield* Schema.decodeUnknownEffect(World)(read(ParityFile.LISTING))
    // Every scenario begins in a folder that the pretend server knows.
    const known = new Set(world.listing.map(({ target }) => JSON.stringify(target.location)))
    for (const { name, start } of scenario) {
      const { place } = start.desk
      expect(place?._tag === "Folder" && known.has(JSON.stringify(place.location)), name).toBe(true)
    }
  })
)

it.effect("records each stage in every arrangement, with spans that add up", () =>
  Effect.gen(function* () {
    const { listing } = yield* RecordWorld
    for (const { stage } of listing) {
      for (const { arrangement, phase, row } of stage) {
        expect(arrangement).toHaveLength(phase === ListingPhase.LOADING ? 0 : 40)
        for (const { group, offset, span } of arrangement) {
          expect(offset.toSorted((left, right) => left - right)).toEqual(row.map((_, index) => index))
          const total = span.reduce((sum, { count }) => sum + count, 0)
          expect(total).toBe(group === GroupField.NONE ? 0 : row.length)
        }
      }
    }
  })
)

it.effect("tells the lines of a listing with its headers, filtered or not", () =>
  Effect.gen(function* () {
    const world = yield* RecordWorld
    const view = { group: GroupField.KIND, field: SortField.SIZE, order: SortOrder.DESCENDING }
    expect(FolderLine(world, "trip/", view)).toEqual([
      { header: "Folders" },
      { row: "day" },
      { header: "Images" },
      { row: "sea.jpg" },
      { row: "sun.jpg" },
      { header: "Documents" },
      { row: "log.txt" }
    ])
    expect(FolderLine(world, "trip/", { ...view, filter: "SUN" })).toEqual([{ header: "Images" }, { row: "sun.jpg" }])
    // A folder that still loads is in the provider's order, whatever was asked for.
    expect(FolderLine(world, "slow/", view).map((line) => Object.keys(line)[0])).toEqual(["row", "row", "row", "row"])
    const search = world.listing.find(({ target }) => target._tag === "Search")
    expect(search && LineOf(world, search.target)).toEqual([{ row: "sea.jpg" }, { row: "sun.jpg" }])
    expect(() => FolderLine(world, "nowhere/")).toThrow("nowhere/")
  })
)

it.effect.each(Object.values(Platform))(
  "passes a %s player that lacks the declared gaps and nothing else",
  (platform) =>
    Effect.gen(function* () {
      const { scenario } = yield* Schema.decodeUnknownEffect(ScenarioFile)(read(ParityFile.SCENARIO))
      const gap = new Map<string, { readonly miss: string }>(Object.entries(FeatureGap[platform]))
      const play = (honest: boolean): Report["result"] =>
        scenario.map(({ act, feature, name }) => {
          const miss = honest ? gap.get(feature)?.miss : undefined
          const seen: Observation[] = []
          for (const [at, one] of act.entries()) {
            const gesture = one.do.findIndex((it) => it._tag === "Press" && it.command === miss)
            if (gesture >= 0) return { scenario: name, seen, missing: { act: at, gesture }, error: null }
            const { preview } = one.see
            const drawn = miss === "preview" && preview ? { preview: { ...preview, text: "something else" } } : {}
            seen.push({ ...one.see, ...drawn })
          }
          return { scenario: name, seen, missing: null, error: null }
        })
      const check = (honest: boolean) =>
        ReportProblem(scenario, { platform, run: "1", result: play(honest) }, { platform, run: "1" })
      expect(check(true)).toEqual([])
      // Whoever claims to have everything is told of each gap.
      expect(check(false)).toHaveLength(scenario.filter(({ feature }) => gap.has(feature)).length)
    })
)
