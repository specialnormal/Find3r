import { expect, it } from "vitest"

import { CaseTable, EveryLetter } from "./case"

const table = CaseTable()

it("writes only the letters that change, with up to three in their place", () => {
  const [lower = "", upper = ""] = table.split("static const uint32_t ").slice(1)
  expect(lower).toContain("{0x41,0x61,0x0,0x0}")
  expect(lower).not.toContain("{0x61,")
  // İ becomes two letters, and ß in capitals as well.
  expect(lower).toContain("{0x130,0x69,0x307,0x0}")
  expect(upper).toContain("{0xdf,0x53,0x53,0x0}")
  expect(upper).toContain("{0xfb03,0x46,0x46,0x49}")
})

it("joins neighbours to one range", () => {
  const cased = table.slice(table.indexOf("cased"))
  expect(cased).toContain("{0x41,0x5a}")
  expect(cased).toContain("{0x61,0x7a}")
})

it("goes through every letter and leaves out the halves of pairs", () => {
  const all = EveryLetter((letter) => letter).split("\n")
  expect(all).toHaveLength(0x110000 - 0x800 + 2)
  expect(all.at(-2)).toBe("\u{10ffff}")
})
