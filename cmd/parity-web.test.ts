import { expect, it } from "@effect/vitest"

import section from "@/app/parity/section.json"
import { CellAt, HeaderOf, SectionOf, VisibleOf } from "@/client/usecase/section.usecase"

it.each(section.vector)(
  "places rows and headers of $name",
  ({ cell, group, header, lane, line, rowCount, visible }) => {
    const own = SectionOf({ lane, rowCount, group })
    expect(own.line).toBe(line)
    expect(HeaderOf(own)).toEqual(header)
    for (const { offset, ...place } of cell) expect(CellAt(own, offset)).toEqual(place)
    for (const { end, first, last, start } of visible) expect(VisibleOf(own, first, last)).toEqual({ start, end })
  }
)
