import { ViewMode } from "@/shared/config/look.config"
import type { ListingGroup } from "@/shared/dto/listing.dto"

interface Shape {
  /** Cells in one line: 1 in a list or a column. Null in the gallery, whose strip is one endless line. */
  readonly lane: number | null
  readonly rowCount: number
  readonly group: ReadonlyArray<ListingGroup>
}

interface Cell {
  readonly offset: number
  readonly line: number
  readonly column: number
}

/** Places everything one by one. The apps must reach the same by arithmetic, for up to 250,000 rows. */
export const PlaceSection = ({ group, lane, rowCount }: Shape) => {
  const cell: Cell[] = []
  const header: Array<{ readonly label: string; readonly line: number; readonly column: number }> = []
  let line = 0
  const part = group.length > 0 ? group : [{ label: null, count: rowCount }]
  for (const { count, label } of part) {
    if (label !== null) {
      header.push({ label, line, column: lane === null ? cell.length : 0 })
      if (lane !== null) line++
    }
    for (let at = 0; at < count; at++) {
      const offset = cell.length
      if (lane === null) cell.push({ offset, line, column: offset })
      else cell.push({ offset, line: line + Math.floor(at / lane), column: at % lane })
    }
    if (lane !== null) line += Math.ceil(count / lane)
  }
  const place = (offset: number) => cell[offset]
  return { header, line: lane === null ? Math.min(rowCount, 1) : line, place }
}

const one = (label: string, count: number) => ({ label, count })
const shape = [
  { name: "no rows", rowCount: 0, group: [] },
  { name: "without groups", rowCount: 11, group: [] },
  { name: "one group", rowCount: 4, group: [one("Folders", 4)] },
  {
    name: "groups that end inside a line",
    rowCount: 14,
    group: [one("Folders", 2), one("Images", 5), one("Documents", 1), one("Other", 6)]
  },
  {
    name: "groups that fill their lines",
    rowCount: 24,
    group: [one("Today", 12), one("Yesterday", 12)]
  },
  {
    name: "a full listing",
    rowCount: 250_000,
    group: [one("Folders", 3_000), one("Images", 100_001), one("Zero bytes", 146_999)]
  }
]
/** Icon widths leave from one cell to many in a line. */
const layout = [
  { view: ViewMode.LIST, lane: 1 },
  { view: ViewMode.ICON, lane: 1 },
  { view: ViewMode.ICON, lane: 3 },
  { view: ViewMode.ICON, lane: 4 },
  { view: ViewMode.ICON, lane: 7 },
  { view: ViewMode.GALLERY, lane: null }
]

/** Vectors for the function in each app that places rows and headers. `app/parity/README.md` explains the format. */
export const RecordSection = () => ({
  vector: shape.flatMap(({ group, name, rowCount }) =>
    layout.map(({ lane, view }) => {
      const { header, line, place } = PlaceSection({ lane, rowCount, group })
      const every = Array.from({ length: rowCount }, (_, offset) => offset)
      // A long listing is told by both sides of every border, a little of its middle and its end.
      const border = group.reduce<number[]>((all, { count }) => [...all, (all.at(-1) ?? 0) + count], [0])
      const near = new Set([...border.flatMap((at) => [at - 1, at, at + 1]), Math.floor(rowCount / 2)])
      const cell = every
        .filter((offset) => rowCount <= 100 || near.has(offset))
        .flatMap((offset) => place(offset) ?? [])
      const range =
        lane === null
          ? []
          : [
              [0, 2],
              [2, 4],
              [Math.floor(line / 2), Math.floor(line / 2) + 9]
            ]
      const visible = range.flatMap(([first = 0, last = 0]) => {
        const inside = every.filter((offset) => {
          const at = place(offset)
          return at !== undefined && at.line >= first && at.line <= last
        })
        const start = inside[0]
        return start === undefined ? [] : [{ first, last, start, end: start + inside.length }]
      })
      const width = view === ViewMode.ICON ? `, ${lane} in a line` : ""
      return { name: `${view}: ${name}${width}`, view, lane, rowCount, group, line, header, cell, visible }
    })
  )
})
