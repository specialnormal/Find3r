import { IconBox, IconMargin, LineSize } from "@/client/config/grid.config"
import { ViewMode, type IconSize } from "@/shared/config/look.config"
import type { ListingGroup } from "@/shared/dto/listing.dto"

import type { Pane } from "./pane.usecase"
import { CellAt, LineAt, SectionOf, type Section } from "./section.usecase"

/** What decides how many rows fit side by side. */
export interface Frame {
  readonly mode: ViewMode
  readonly iconSize: IconSize
  readonly itemInfo: boolean
  readonly size: { readonly width: number; readonly height: number }
}

/** How tall a line of rows is, or how wide an item of the strip. */
export const RowSize = ({ iconSize, itemInfo, mode }: Pick<Frame, "iconSize" | "itemInfo" | "mode">): number => {
  if (mode === ViewMode.GALLERY) return LineSize.STRIP
  return mode === ViewMode.ICON ? IconBox[iconSize].height + (itemInfo ? LineSize.FACT : 0) : LineSize.ROW
}

/** Rows in a line. Null in the gallery, where the only line has no end. */
export const LaneOf = ({ iconSize, mode, size }: Frame): number | null => {
  if (mode === ViewMode.GALLERY) return null
  if (mode !== ViewMode.ICON) return 1
  return Math.max(Math.floor((size.width - 2 * IconMargin) / IconBox[iconSize].width), 1)
}

/** What Page Up and Page Down move by: lines on a screen, or items of the strip less the one that stays in sight. */
export const PageOf = (frame: Frame): number => {
  const { height, width } = frame.size
  const fit = Math.floor((frame.mode === ViewMode.GALLERY ? width : height) / RowSize(frame))
  return Math.max(frame.mode === ViewMode.GALLERY ? fit - 1 : fit, 1)
}

/** Reads the groups from the listing each time, because they may change while its revision stays the same. */
export const SectionIn = (frame: Frame, { listing }: Pane): Section =>
  SectionOf({ lane: LaneOf(frame), rowCount: listing?.rowCount ?? 0, group: listing?.group ?? [] })

const made = new WeakMap<ReadonlyArray<ListingGroup>, { readonly key: string; readonly size: ReadonlyArray<number> }>()

/**
 * The height of every line, or undefined when all are alike. Only headers between icons differ from the rows. It is made
 * once for as long as the groups are the same list, because the virtual list compares it by identity.
 */
export const SizeOf = (frame: Frame, { listing }: Pane, section: Section): ReadonlyArray<number> | undefined => {
  const group = listing?.group
  if (frame.mode !== ViewMode.ICON || !group || group.length === 0) return
  const row = RowSize(frame)
  const key = `${section.lane}:${row}`
  const known = made.get(group)
  if (known?.key === key) return known.size
  const size = Array.from({ length: section.line }, (): number => row)
  for (const { line } of section.part) size[line - 1] = LineSize.HEAD
  made.set(group, { key, size })
  return size
}

/** The item of the virtual list that brings a row into sight. The first row of a group comes with its header. */
export const RevealAt = (section: Section, index: number, top: boolean): number => {
  if (section.lane === null) return index
  const { line } = CellAt(section, index)
  const first = LineAt(section, line - 1)?._tag === "Header"
  // Anywhere but at the very top, showing the header might leave the row itself below the edge.
  return first && (top || line === 1) ? line - 1 : line
}
