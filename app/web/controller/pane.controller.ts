import { Effect, Queue, Schema, Stream } from "effect"
import { Mount } from "effect/ui"
import { VirtualList } from "effect/ui/kit"

import { SortText } from "@/client/config/menu.config"
import { RevealAt, RowSize, SectionIn, SizeOf } from "@/client/usecase/grid.usecase"
import { IsLoading, PaneState, RowCount, RowDrawn, type Pane } from "@/client/usecase/pane.usecase"
import { PlaceName } from "@/client/usecase/place.usecase"
import { HeaderOf, LineAt, type Section } from "@/client/usecase/section.usecase"
import { FinderMessage, type FinderModel } from "@/client/usecase/state.usecase"
import { ListingPhase, SortField, SortOrder } from "@/shared/config/listing.config"
import { ViewMode } from "@/shared/config/look.config"

import { Glyph, GlyphIcon } from "./icon.controller"
import { IsApple, RowOf, Unheard, type FilesHelper, type Scene } from "./row.controller"

const Size = Schema.Struct({ width: Schema.Finite, height: Schema.Finite })
/** Tells how much room the rows have. */
export const WatchSize = Mount.makeStream("WatchSize", {}, (node: HTMLElement) =>
  Stream.callback<typeof Size.Type>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const observer = new ResizeObserver(([entry]) => {
          if (entry) Queue.offerUnsafe(queue, { width: entry.contentRect.width, height: entry.contentRect.height })
        })
        observer.observe(node)
        return observer
      }),
      (observer) => Effect.sync(() => observer.disconnect())
    )
  )
)

/** Above this, a painted background grows too tall for browsers to draw sharply, so each row paints its own stripe. */
const stripeLimit = 500

const role = {
  [ViewMode.LIST]: { list: "rowgroup", row: "row" },
  [ViewMode.ICON]: { list: "presentation", row: "option" },
  [ViewMode.COLUMN]: { list: "group", row: "option" },
  [ViewMode.GALLERY]: { list: "presentation", row: "option" }
} as const satisfies Record<ViewMode, { readonly list: string; readonly row: string }>

/** A row, or its place while it is on the way. */
const cellAt = (h: FilesHelper, scene: Scene, at: number, pane: Pane, index: number) => {
  const { mode } = scene.finder
  const row = RowDrawn(pane, index)
  return row
    ? RowOf[mode](h, scene, at, pane, row, index)
    : h.div
        .key(`wait:${pane.serial}:${index}`)
        .class("row", "waiting", index % 2 === 1 && "odd")
        .attrs({ role: role[mode].row, "aria-busy": "true" })
}

/** The header of a group takes a whole line. It is read out, but nobody can select or focus it. */
const headerAt = (h: FilesHelper, mode: ViewMode, line: number, label: string) => {
  const head = h.div.key(`head:${line}`).class("group-head")
  return mode === ViewMode.LIST
    ? head.attrs({ role: "row" }).children(h.span.attrs({ role: "gridcell", "aria-colspan": "4" }).children(label))
    : head.attrs({ role: "presentation" }).children(label)
}

const lineAt = (h: FilesHelper, scene: Scene, at: number, pane: Pane, section: Section, item: number) => {
  const { mode } = scene.finder
  const place = (index: number) => ({ "aria-posinset": String(index + 1), "aria-setsize": String(section.rowCount) })
  if (mode === ViewMode.GALLERY) {
    const label = HeaderOf(section).find(({ column }) => column === item)?.label
    return h.div
      .key(`item:${item}`)
      .class("strip-item")
      .attrs({ role: "presentation" })
      .children(
        label !== undefined && h.span.class("strip-head").attrs({ role: "presentation" }).children(label),
        cellAt(h, scene, at, pane, item).attrs(place(item))
      )
  }
  const line = LineAt(section, item)
  if (line?._tag === "Header") return headerAt(h, mode, item, line.label)
  const start = line?.start ?? item
  // The rows of a table count its headers too, and the virtual list numbers them so.
  if (mode === ViewMode.LIST) return cellAt(h, scene, at, pane, start)
  return h.div
    .key(`line:${item}`)
    .class("line")
    .attrs({ role: "presentation" })
    .children(
      Array.from({ length: (line?.end ?? start) - start }, (_, column) =>
        cellAt(h, scene, at, pane, start + column).attrs(place(start + column))
      )
    )
}

/** One folder's rows. Only the ones in sight exist in the page. */
export const PaneOf = (h: FilesHelper, scene: Scene, at: number, pane: Pane) => {
  const { finder } = scene
  const { mode, reveal } = finder
  const section = SectionIn(finder, pane)
  const size = SizeOf(finder, pane, section)
  const strip = mode === ViewMode.GALLERY
  const count = strip ? section.rowCount : section.line
  return VirtualList(h, {
    key: `${mode}:${pane.serial}`,
    props: {
      count,
      itemSize: RowSize(finder),
      ...(size ? { sizes: size } : {}),
      measure: false,
      horizontal: strip,
      overscan: mode === ViewMode.ICON ? 3 : 12,
      initialCount: 40,
      // The table's own header is its first row.
      ...(mode === ViewMode.LIST ? { firstPosition: 2 } : {}),
      dataset: `${mode}:${pane.serial}:${RowSize(finder)}`,
      ...(reveal && at === finder.active
        ? {
            scrollTo: {
              target: { _tag: "Index" as const, index: RevealAt(section, reveal.index, reveal.top) },
              align: reveal.top ? ("start" as const) : ("nearest" as const),
              id: reveal.id
            }
          }
        : {})
    },
    onEmit: {
      Scrolled: ({ first, last }) => FinderMessage.Scrolled({ serial: pane.serial, first, last })
    },
    view: (part) =>
      part
        .viewport(
          h.div
            .class(
              "viewport",
              count === 0 && "bare",
              (count > stripeLimit || section.part.some(({ label }) => label !== null)) && "long"
            )
            .attrs({
              role: role[mode].list,
              ...(mode === ViewMode.COLUMN ? { "aria-label": PlaceName(pane.target.location) } : {})
            })
            .on("click", () => FinderMessage.ClickedBlank({ pane: at }))
            // The menu that a right click opens is then about the folder itself.
            .on("mousedown", ({ button, ctrl }) =>
              FinderMessage.PointedBlank({ pane: at, pick: button === 2 || (ctrl && IsApple()) })
            )
            .onMount(WatchSize().pipe(Mount.map(FinderMessage.Measured)))
        )
        .children(
          part
            .list(h.div.class("lines").attrs({ role: "presentation" }))
            .children(
              part.items.map((index) => part.item({ element: lineAt(h, scene, at, pane, section, index), index }))
            )
        )
  })
}

/** What stands in place of the rows when there are none. */
export const NoticeIn = (h: FilesHelper, finder: FinderModel, pane: Pane) => {
  const place = (name: string) => h.div.class(name).on("keydown", Unheard)
  const retry = h.button
    .class("button")
    .attrs({ type: "button" })
    .on("click", FinderMessage.AskedRetry({ serial: pane.serial }))
    .children("Try Again")
  const count = RowCount(pane)
  const broken = pane.listing?.phase === ListingPhase.FAILED
  if (pane.state === PaneState.FAILED || (broken && count === 0)) {
    return place("notice")
      .attrs({ role: "alert" })
      .children(h.strong("This folder cannot be opened"), h.p(pane.problem ?? "The provider did not answer."), retry)
  }
  if (IsLoading(pane) && count === 0) {
    return h.div.class("notice").attrs({ role: "status" }).children(h.span.class("spinner"), h.p("Loading…"))
  }
  if (count > 0) {
    // The status bar speaks for the active folder only.
    return broken && finder.mode === ViewMode.COLUMN
      ? place("column-foot")
          .attrs({ role: "alert" })
          .children(h.span.class("cut").children("The rest could not be read."), retry)
      : undefined
  }
  const prefix = pane.target._tag === "Search"
  const none = prefix || (pane.listing?.arrangement.filter ?? "") !== ""
  const advice = prefix
    ? "No path here or in a subfolder starts with this text. Upper and lower case must match."
    : none
      ? "Try other letters, or search for names starting with your text."
      : "Drop files here to upload them."
  return h.div
    .class("notice")
    .children(h.strong(none ? "Nothing found" : "This folder is empty"), finder.mode !== ViewMode.COLUMN && h.p(advice))
}

const column = [
  { field: SortField.NAME, cell: "cell-name" },
  { field: SortField.MODIFIED, cell: "cell-date" },
  { field: SortField.SIZE, cell: "cell-size" },
  { field: SortField.KIND, cell: "cell-kind" }
] as const

/** The column headings of the list. A click sorts, and another one turns the order around. */
export const HeadingOf = (h: FilesHelper, { arrangement }: FinderModel) =>
  h.div
    .class("head")
    .on("keydown", Unheard)
    .attrs({ role: "row", "aria-rowindex": "1" })
    .children(
      column.map(({ cell, field }) => {
        const on = arrangement.field === field
        const down = arrangement.order === SortOrder.DESCENDING
        return h.div
          .key(field)
          .class("head-cell", cell, on && "on")
          .attrs({ role: "columnheader", "aria-sort": on ? (down ? "descending" : "ascending") : "none" })
          .children(
            h.button
              .class("head-button")
              .attrs({ type: "button" })
              .on("click", FinderMessage.ChangedSort({ field }))
              .children(
                h.span.class("cut").children(SortText[field]),
                on && h.span.class("sort", down && "down").children(GlyphIcon(h, Glyph.CHEVRON))
              )
          )
      })
    )
