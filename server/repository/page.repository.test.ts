import { expect, it } from "@effect/vitest"
import { Effect, FileSystem, Layer } from "effect"

import { PageFrom } from "../adapter/page.adapter"
import { PageAbsentLayer, PageRepository, PageRepositoryLayer } from "./page.repository"

const build = "0123456789abcdef"
/** Column 0 is ours, column 5 is code that the bundler wrote, and column 10 is ours again. */
const map = { build, version: 3, names: [], sources: ["app/web/main.ts"], mappings: "AAAA,K,KAEE" }

const world = (text: string | undefined) => {
  const count = { read: 0 }
  const file = FileSystem.layerNoop({
    ...(text !== undefined && {
      readFileString: () =>
        Effect.sync(() => {
          count.read++
          return text
        })
    })
  })
  return { count, layer: PageRepositoryLayer.pipe(Layer.provide(PageFrom("/web.map")), Layer.provide(file)) }
}
const find = (column: number, from = build) =>
  Effect.flatMap(PageRepository, (page) => page.find({ build: from, place: [{ line: 1, column }] }))

it.effect("tells where in the source a place of the bundle comes from", () => {
  const { count, layer } = world(JSON.stringify(map))
  return Effect.gen(function* () {
    expect(count.read).toBe(0)
    expect(yield* find(1)).toEqual([{ path: "app/web/main.ts", line: 1, column: 1 }])
    expect(yield* find(11)).toEqual([{ path: "app/web/main.ts", line: 3, column: 3 }])
    // The mapped place before it is not blamed.
    expect(yield* find(7)).toEqual([])
    expect(yield* find(1, "fedcba9876543210")).toEqual([])
    expect(count.read).toBe(1)
  }).pipe(Effect.provide(layer))
})

it.effect("knows no place without a map that can be read", () =>
  Effect.gen(function* () {
    for (const text of [undefined, "", "{}"]) {
      expect(yield* find(1).pipe(Effect.provide(world(text).layer))).toEqual([])
    }
    expect(yield* find(1).pipe(Effect.provide(PageAbsentLayer))).toEqual([])
  })
)
