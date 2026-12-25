import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

import { expect, it } from "@effect/vitest"
import { Effect } from "effect"

import { Corpus, MakeDice } from "./corpus"

const folder = join(import.meta.dirname, "../edge/service/corpus")

it.effect.each(Object.entries(Corpus))(
  "the service of Edge is asked what the code of today answers: %s",
  ([name, make]) =>
    Effect.gen(function* () {
      const text = yield* make
      // Only whether they are equal, because a difference of this size says nothing.
      expect(text === readFileSync(join(folder, name), "utf8"), "write it again: bun cmd/corpus.bun.ts").toBe(true)
    })
)

it("has a file for every question and no other", () => {
  expect(readdirSync(folder).sort()).toEqual(Object.keys(Corpus).sort())
})

it("throws the same dice for the same seed", () => {
  const throwAll = (seed: number) => {
    const dice = MakeDice(seed)
    return Array.from({ length: 200 }, () => [dice.roll(6), dice.pick(["a", "b", "c"])])
  }
  expect(throwAll(1)).toEqual(throwAll(1))
  expect(throwAll(1)).not.toEqual(throwAll(2))
  expect(new Set(throwAll(1).map(([number]) => number)).size).toBe(6)
  expect(new Set(throwAll(1).map(([, letter]) => letter))).toEqual(new Set(["a", "b", "c"]))
})
