import { expect, it } from "@effect/vitest"

import { GroupAt, LineAt, RowBeside, SectionOf, VisibleOf } from "./section.usecase"

const group = [
  { label: "Folders", count: 2 },
  { label: "Images", count: 5 },
  { label: "Other", count: 1 }
]
const list = SectionOf({ lane: 1, rowCount: 8, group })
const icon = SectionOf({ lane: 3, rowCount: 8, group })

it("tells what each line holds, and nothing past the end", () => {
  expect(LineAt(icon, 0)).toEqual({ _tag: "Header", label: "Folders", count: 2 })
  expect(LineAt(icon, 4)).toEqual({ _tag: "Row", start: 5, end: 7 })
  expect(LineAt(icon, 7)).toBeUndefined()
  expect(LineAt(icon, -1)).toBeUndefined()
  expect(LineAt(SectionOf({ lane: null, rowCount: 8, group }), 0)).toEqual({ _tag: "Row", start: 0, end: 8 })
  expect(VisibleOf(icon, 0, 0)).toBeUndefined()
  expect([GroupAt(icon, 6), GroupAt(SectionOf({ lane: 1, rowCount: 8, group: [] }), 6)]).toEqual(["Images", null])
})

it.each([
  { name: "steps down over a header", section: list, from: 1, by: 1, to: 2 },
  { name: "steps up over a header", section: list, from: 2, by: -1, to: 1 },
  { name: "stays on the first row below the first header", section: list, from: 0, by: -1, to: 0 },
  { name: "stays on the last row", section: list, from: 7, by: 1, to: 7 },
  { name: "goes a page down past a header", section: list, from: 0, by: 2, to: 2 },
  { name: "lands on the first row after a page up", section: list, from: 6, by: -20, to: 0 },
  { name: "lands on the last row after a page down", section: list, from: 0, by: 20, to: 7 },
  { name: "keeps the column in the next group", section: icon, from: 1, by: 1, to: 3 },
  { name: "falls onto a shorter line", section: icon, from: 4, by: 1, to: 6 },
  { name: "falls onto a shorter line above", section: icon, from: 4, by: -1, to: 1 }
])("$name", ({ by, from, section: one, to }) => {
  expect(RowBeside(one, from, by)).toBe(to)
})
