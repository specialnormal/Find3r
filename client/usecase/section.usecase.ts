import type { ListingGroup } from "@/shared/dto/listing.dto"

export interface Shape {
  /** Cells in one line: 1 in a list or a column. Null in the gallery, whose strip is one endless line. */
  readonly lane: number | null
  readonly rowCount: number
  readonly group: ReadonlyArray<ListingGroup>
}

/** A group and the lines it takes. Without groups the whole listing is one part that has no header. */
interface Part {
  readonly label: string | null
  /** Offsets from `start` up to, but not including, `end`. */
  readonly start: number
  readonly end: number
  /** The first line with rows. A header has the line before it. */
  readonly line: number
}

export interface Section {
  readonly lane: number | null
  readonly rowCount: number
  /** Lines in all, headers included. */
  readonly line: number
  readonly part: ReadonlyArray<Part>
}

export interface Cell {
  readonly line: number
  readonly column: number
}

/**
 * Places rows and headers. A listing has at most 100 groups, so everything here is arithmetic over those and never over
 * its rows. Take it from the listing on every draw: the groups may change while the revision stays the same.
 */
export const SectionOf = ({ group, lane, rowCount }: Shape): Section => {
  if (lane === null) {
    let end = 0
    const part = group.map(({ count, label }) => ({ label, start: end, end: (end += count), line: 0 }))
    return { lane, rowCount, line: Math.min(rowCount, 1), part }
  }
  let start = 0
  let line = 0
  const part = (group.length > 0 ? group : [{ label: null, count: rowCount }]).map(({ count, label }): Part => {
    const own = { label, start, end: start + count, line: line + (label === null ? 0 : 1) }
    start = own.end
    line = own.line + Math.ceil(count / lane)
    return own
  })
  return { lane, rowCount, line, part }
}

export const CellAt = ({ lane, part }: Section, offset: number): Cell => {
  if (lane === null) return { line: 0, column: offset }
  const own = part.find(({ end }) => offset < end) ?? part.at(-1)
  if (!own) return { line: 0, column: 0 }
  const at = offset - own.start
  return { line: own.line + Math.floor(at / lane), column: at % lane }
}

/** Where each header goes. In the gallery a header marks the first item of its group and takes no place. */
export const HeaderOf = ({ lane, part }: Section) =>
  part.flatMap(({ label, line, start }) =>
    label === null ? [] : [{ label, line: lane === null ? 0 : line - 1, column: lane === null ? start : 0 }]
  )

/** What a line holds: the header of a group, or the rows from `start` up to `end`. */
export type Line =
  | { readonly _tag: "Header"; readonly label: string; readonly count: number }
  | { readonly _tag: "Row"; readonly start: number; readonly end: number }

export const LineAt = ({ lane, part, rowCount }: Section, line: number): Line | undefined => {
  if (lane === null) return line === 0 && rowCount > 0 ? { _tag: "Row", start: 0, end: rowCount } : undefined
  const own = part.findLast((one) => one.line - (one.label === null ? 0 : 1) <= line)
  if (!own || line < 0) return
  if (line < own.line) return { _tag: "Header", label: own.label ?? "", count: own.end - own.start }
  const start = own.start + (line - own.line) * lane
  return start < own.end ? { _tag: "Row", start, end: Math.min(start + lane, own.end) } : undefined
}

/** The rows that these lines show, or undefined when they show none. */
export const VisibleOf = (section: Section, first: number, last: number) => {
  const end = Math.min(last, section.line - 1)
  let from = Math.max(first, 0)
  let to = end
  while (from <= end && LineAt(section, from)?._tag !== "Row") from++
  while (to >= from && LineAt(section, to)?._tag !== "Row") to--
  const top = LineAt(section, from)
  const bottom = LineAt(section, to)
  return from <= to && top?._tag === "Row" && bottom?._tag === "Row" ? { start: top.start, end: bottom.end } : undefined
}

/** The group a row belongs to. */
export const GroupAt = ({ part }: Section, offset: number): string | null =>
  part.find(({ end }) => offset < end)?.label ?? null

/** The row in the same column `by` lines away. Headers do not count, and a page that ends on one goes on past it. */
export const RowBeside = (section: Section, offset: number, by: number): number => {
  const { column, line } = CellAt(section, offset)
  const way = Math.sign(by)
  let to = Math.min(Math.max(line + by, 0), section.line - 1)
  if (LineAt(section, to)?._tag === "Header") to += way
  // Above the first header there is nothing, so a page up lands on the row below it.
  if (LineAt(section, to)?._tag !== "Row") to -= 2 * way
  const found = LineAt(section, to)
  return found?._tag === "Row" ? Math.min(found.start + column, found.end - 1) : offset
}
