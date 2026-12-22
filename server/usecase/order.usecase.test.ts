import { expect, it } from "@effect/vitest"
import { Effect, Schema } from "effect"

import { NaturalKey, SortIndex } from "./order.usecase"

const sorted = (name: ReadonlyArray<string>) =>
  name.map((text) => ({ text, key: NaturalKey(text) })).sort((left, right) => (left.key < right.key ? -1 : 1))
const inOrder = (...name: string[]) => {
  expect(sorted([...name].reverse()).map(({ text }) => text)).toEqual(name)
}

it("orders names as Finder does", () => {
  inOrder("a1", "a2", "a10", "a100")
  inOrder("apple", "Banana", "cherry")
  inOrder("file", "file 2", "file 10", "file-1b")
  inOrder("v1.2", "v1.10", "v2")
  inOrder("e", "é", "f")
  // A leading Thai vowel is written before the consonant it follows in the dictionary.
  inOrder("กา", "เก", "ขา", "เข", "ค")
  inOrder("a007", "a7", "a8")
})

it("keeps different names apart so the order never depends on arrival", () => {
  expect(NaturalKey("A")).not.toBe(NaturalKey("a"))
  expect(NaturalKey("a01")).not.toBe(NaturalKey("a1"))
})

it.effect.prop(
  "sorts like a stable sort at every length",
  [Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 9 }))), Schema.Int],
  ([value, repeat]) =>
    Effect.gen(function* () {
      // Long enough to need several merge passes.
      const all = Array.from(
        { length: value.length * (1 + (Math.abs(repeat) % 700)) },
        (_, index) => value[(index * 7) % value.length]
      )
      const at = (index: number) => all[index] ?? 0
      const compare = (left: number, right: number) => at(left) - at(right)
      const index = Uint32Array.from(all, (_, position) => position)
      const expected = Array.from(index).sort((left, right) => compare(left, right) || left - right)
      expect(Array.from(yield* SortIndex(index, compare))).toEqual(expected)
    }),
  { arbitrary: { runs: 60 } }
)

it.effect("lets other work run while it sorts", () =>
  Effect.gen(function* () {
    let turn = 0
    let done = false
    const other = Effect.gen(function* () {
      while (!done) {
        turn++
        yield* Effect.yieldNow
      }
    })
    yield* Effect.forkChild(other)
    const size = 100_000
    const value = Float64Array.from({ length: size }, (_, index) => (index * 7_919) % size)
    const result = yield* SortIndex(
      Uint32Array.from(value, (_, index) => index),
      (left, right) => (value[left] ?? 0) - (value[right] ?? 0)
    )
    done = true
    expect(value[result[0] ?? -1]).toBe(0)
    expect(value[result[size - 1] ?? -1]).toBe(size - 1)
    expect(turn).toBeGreaterThan(20)
  })
)
