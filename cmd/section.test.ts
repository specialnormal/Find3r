import { expect, it } from "@effect/vitest"

import { PlaceSection, RecordSection } from "./section"

const group = [
  { label: "Folders", count: 2 },
  { label: "Images", count: 5 },
  { label: "Other", count: 1 }
]

it("puts a header line above the rows of each group in a list", () => {
  const { header, line, place } = PlaceSection({ lane: 1, rowCount: 8, group })
  expect(header).toEqual([
    { label: "Folders", line: 0, column: 0 },
    { label: "Images", line: 3, column: 0 },
    { label: "Other", line: 9, column: 0 }
  ])
  expect(line).toBe(11)
  expect([0, 1, 2, 6, 7].map(place)).toEqual([
    { offset: 0, line: 1, column: 0 },
    { offset: 1, line: 2, column: 0 },
    { offset: 2, line: 4, column: 0 },
    { offset: 6, line: 8, column: 0 },
    { offset: 7, line: 10, column: 0 }
  ])
})

it("starts every group of icons on a line of its own", () => {
  const { header, line, place } = PlaceSection({ lane: 3, rowCount: 8, group })
  expect(header.map((one) => one.line)).toEqual([0, 2, 5])
  expect(line).toBe(7)
  expect([1, 2, 4, 5, 6, 7].map(place)).toEqual([
    { offset: 1, line: 1, column: 1 },
    { offset: 2, line: 3, column: 0 },
    { offset: 4, line: 3, column: 2 },
    { offset: 5, line: 4, column: 0 },
    { offset: 6, line: 4, column: 1 },
    { offset: 7, line: 6, column: 0 }
  ])
})

it("keeps the gallery's strip on one line, where a header marks its first item and takes no room", () => {
  const { header, line, place } = PlaceSection({ lane: null, rowCount: 8, group })
  expect(header).toEqual([
    { label: "Folders", line: 0, column: 0 },
    { label: "Images", line: 0, column: 2 },
    { label: "Other", line: 0, column: 7 }
  ])
  expect(line).toBe(1)
  expect(place(7)).toEqual({ offset: 7, line: 0, column: 7 })
})

it("needs no header without groups, and no line without rows", () => {
  const plain = PlaceSection({ lane: 3, rowCount: 7, group: [] })
  expect([plain.header, plain.line, plain.place(6)]).toEqual([[], 3, { offset: 6, line: 2, column: 0 }])
  expect(PlaceSection({ lane: 1, rowCount: 0, group: [] }).line).toBe(0)
  expect(PlaceSection({ lane: null, rowCount: 0, group: [] }).line).toBe(0)
})

it("lists in each vector the offsets that its lines show", () => {
  for (const { cell, visible } of RecordSection().vector) {
    for (const { end, first, last, start } of visible) {
      for (const { line, offset } of cell) {
        expect(offset >= start && offset < end).toBe(line >= first && line <= last)
      }
    }
  }
})
