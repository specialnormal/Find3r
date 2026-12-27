import { expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { Digest } from "effect/crypto"

import { PageMark, PageOf } from "./page"

const map = (mappings: string) =>
  JSON.stringify({ version: 3, sources: ["app/web/main.ts"], sourcesContent: ["secret"], names: ["secret"], mappings })

it.effect("numbers the bundle and its map alike, and moves no column", () =>
  Effect.gen(function* () {
    const script = `const a="${PageMark}",b="${PageMark}"`
    const page = yield* PageOf(script, map("AAAA"))
    const { build, ...rest } = JSON.parse(page.map)
    expect(build).toMatch(/^[0-9a-f]{16}$/)
    expect(page.build).toBe(build)
    expect(page.script).toBe(`const a="${build}",b="${build}"`)
    expect(page.script).toHaveLength(script.length)
    expect(rest).toEqual({ version: 3, names: [], sources: ["app/web/main.ts"], mappings: "AAAA" })
    // The same bundle may come from other lines, for example after a comment was added.
    expect((yield* PageOf(script, map("AACA"))).script).not.toBe(page.script)
    // A redeployed stylesheet or page can change while the JavaScript stays identical.
    const style = (text: string) => [{ name: "main.css", body: new TextEncoder().encode(text) }]
    const before = yield* PageOf(script, map("AAAA"), style("body { color: blue }"))
    const after = yield* PageOf(script, map("AAAA"), style("body { color: green }"))
    expect(after.build).not.toBe(before.build)
  }).pipe(Effect.provide(Digest.layerWebCrypto))
)

it.effect("refuses a bundle that would never be known again", () =>
  Effect.gen(function* () {
    expect(yield* Effect.flip(PageOf("const a=1", map("AAAA")))).toMatchObject({ _tag: "PageError" })
  }).pipe(Effect.provide(Digest.layerWebCrypto))
)
