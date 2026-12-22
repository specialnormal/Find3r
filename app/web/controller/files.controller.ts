import { Effect, Queue, Schema, Stream } from "effect"
import { Component, Mount, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { ContextMenu, FileDrop, VirtualList } from "effect/ui/kit"

import { ViewMode } from "@/client/config/finder.config"
import { Action } from "@/client/config/keyboard.config"
import { HintOf, MenuOf } from "@/client/usecase/action.usecase"
import { Finder } from "@/client/usecase/finder.usecase"
import { SizeText, SplitName } from "@/client/usecase/format.usecase"
import { GridOf, ResolveKey } from "@/client/usecase/keyboard.usecase"
import { IsLoading, RowAt, RowCount, type Pane } from "@/client/usecase/pane.usecase"
import { Inside } from "@/client/usecase/place.usecase"
import { IconOf } from "@/client/usecase/preview.usecase"
import { IsChosen, OnlyRow } from "@/client/usecase/selection.usecase"
import { ActivePane, FinderMessage, type FinderModel } from "@/client/usecase/state.usecase"
import { RowKind, SortField, SortOrder } from "@/shared/config/listing.config"
import type { Location, Row } from "@/shared/dto/object.dto"

import { DragType, Metric } from "../config/view.config"
import { Glyph, GlyphIcon, KindIcon } from "./icon.controller"

const Local = UiSchema.TaggedEnum({
  ToggledMenu: { open: Schema.Boolean },
  Hovered: { key: Schema.NullOr(Schema.String) },
  Drafted: { name: Schema.String }
})
const Message = Schema.Union([Finder.receives, Local])
type Message = typeof Message.Type
type H = Html.H<Message>

const isTyping = (node: Element | null) => node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement

/** Brings the focus back to the files whenever the token changes, unless the user is typing somewhere else. */
const KeepFocus = Mount.make("KeepFocus", { args: { token: Schema.String } }, (node: HTMLElement, start, changes) => {
  const take = Effect.sync(() => {
    if (!isTyping(node.ownerDocument.activeElement)) node.focus({ preventScroll: true })
  })
  let seen = start.token
  return Effect.andThen(
    take,
    Stream.runForEach(changes, ({ token }) => {
      if (token === seen) return Effect.void
      seen = token
      return take
    })
  ).pipe(Effect.as(Component.noop))
})

const Size = Schema.Struct({ width: Schema.Finite, height: Schema.Finite })
const WatchSize = Mount.makeStream("WatchSize", {}, (node: HTMLElement) =>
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

/** Selects the name without its extension, as Finder does. */
const EditName = Mount.make("EditName", { args: { end: Schema.Int } }, (field: HTMLInputElement, { end }) =>
  Effect.sync(() => {
    field.focus({ preventScroll: true })
    field.setSelectionRange(0, end)
    return Component.noop
  })
)

const ShowColumn = Mount.make("ShowColumn", {}, (node: HTMLElement) =>
  Effect.sync(() => {
    node.scrollIntoView({ inline: "end", block: "nearest" })
    return Component.noop
  })
)

const apple = () => /Mac|iPhone|iPad/.test(navigator.userAgent)

interface Scene {
  readonly finder: FinderModel
  readonly draft: string | null
  readonly over: string | null
}

const rowId = (pane: Pane, index: number) => `row-${pane.serial}-${index}`

const nameOf = (h: H, scene: Scene, row: Row) => {
  const { finder, draft } = scene
  if (finder.rename?.row.key === row.key) {
    const { problem } = finder.rename
    const dot = row.kind === RowKind.OBJECT ? row.name.lastIndexOf(".") : -1
    const still = () => undefined
    return h.span.class("rename").children(
      h.input
        .class("rename-field")
        .attrs({
          type: "text",
          value: row.name,
          "aria-label": `New name for ${row.name}`,
          "aria-invalid": problem === null ? "false" : "true",
          autocomplete: "off",
          spellcheck: "false"
        })
        .on("input", ({ value }) => Local.Drafted({ name: value }))
        .on("keydown", ({ composing, key }) => {
          if (composing) return
          if (key === "Enter") return FinderMessage.SubmittedName({ name: draft ?? row.name })
          return key === "Escape" ? FinderMessage.CanceledRename() : undefined
        })
        .on("blur", () => FinderMessage.SubmittedName({ name: draft ?? row.name }))
        .on("click", still)
        .on("dblclick", still)
        .on("mousedown", still)
        .onMount(EditName({ end: dot > 0 ? dot : row.name.length })),
      problem !== null && h.span.class("rename-problem").attrs({ role: "alert" }).children(problem)
    )
  }
  if (finder.mode === ViewMode.ICON)
    return h.span.class("caption").children(h.span.class("caption-text").children(row.name))
  const [head, tail] = SplitName(row.name)
  return h.span
    .class("name")
    .attrs({ title: row.name })
    .children(h.span.class("name-head").children(head), tail !== "" && h.span.class("name-tail").children(tail))
}

/** What every view's rows share: pressing, opening, dragging, and taking what is dropped on a folder. */
const rowOf = (h: H, scene: Scene, at: number, pane: Pane, row: Row, index: number) => {
  const { finder, over } = scene
  const active = at === finder.active
  const next = finder.pane[at + 1]?.target
  const chosen = active
    ? IsChosen(finder.choice, row, index)
    : next?._tag === "Folder" &&
      row.kind === RowKind.FOLDER &&
      Inside(pane.target.location, row).prefix === next.location.prefix
  const place = pane.target.location
  const base = h.div
    .key(`${pane.serial}:${index}`)
    .id(rowId(pane, index))
    .class(
      "row",
      chosen && "chosen",
      chosen && !active && "trail",
      active && finder.choice.cursor === index && "cursor",
      over === row.key && "over",
      index % 2 === 1 && "odd",
      !row.addressable && "unsafe"
    )
    .on("mousedown", ({ alt, button, ctrl, meta, shift }) => {
      const menu = button === 2 || (ctrl && apple())
      const plain = button === 0 && !meta && !shift && !ctrl && !alt
      return menu || plain ? FinderMessage.PointedRow({ pane: at, row, index }) : undefined
    })
    .on("click", ({ ctrl, meta, shift }) =>
      FinderMessage.ClickedRow({ pane: at, row, index, extend: shift, toggle: !shift && (apple() ? meta : ctrl) })
    )
    .on("dblclick", () => FinderMessage.OpenedRow({ pane: at, row, index }))
    .attrs({
      "aria-selected": chosen ? "true" : "false",
      ...(row.addressable ? {} : { title: "This name cannot be reached safely, so it can only be looked at." })
    })
  const moved = finder.rename?.row.key === row.key || !row.addressable ? base : base.draggable({ [DragType]: row.key })
  return row.kind === RowKind.FOLDER && row.addressable ? dropInto(moved, Inside(place, row), row.key) : moved
}

const dropInto = <B extends ReturnType<H["div"]["key"]>>(target: B, location: Location, key: string) =>
  target
    .dropTarget({ accepts: [DragType, "Files"] })
    .on("dragenter", Local.Hovered({ key }))
    .on("dragleave", Local.Hovered({ key: null }))
    .on("drop", ({ files }) =>
      files.length > 0
        ? FinderMessage.PickedFile({ file: files, location })
        : FinderMessage.DroppedRow({ target: location, copy: false })
    )

const listRow = (h: H, scene: Scene, at: number, pane: Pane, row: Row, index: number) => {
  const cell = (name: string) => h.span.class("cell", name).attrs({ role: "gridcell" })
  const object = row.kind === RowKind.OBJECT ? row : undefined
  return rowOf(h, scene, at, pane, row, index)
    .attrs({ role: "row" })
    .children(
      cell("cell-name").children(KindIcon(h, IconOf(row)), nameOf(h, scene, row)),
      cell("cell-date").children(object?.modified.label ?? "--"),
      cell("cell-size").children(object ? SizeText(object.size) : "--"),
      cell("cell-kind").children(object?.label ?? "Folder")
    )
}

const iconRow = (h: H, scene: Scene, at: number, pane: Pane, row: Row, index: number) =>
  rowOf(h, scene, at, pane, row, index)
    .attrs({ role: "option", ...(row.addressable ? { title: row.name } : {}) })
    .children(h.span.class("thumb").children(KindIcon(h, IconOf(row))), nameOf(h, scene, row))

const columnRow = (h: H, scene: Scene, at: number, pane: Pane, row: Row, index: number) =>
  rowOf(h, scene, at, pane, row, index)
    .attrs({ role: "option" })
    .children(
      KindIcon(h, IconOf(row)),
      nameOf(h, scene, row),
      row.kind === RowKind.FOLDER && h.span.class("deeper").children(GlyphIcon(h, Glyph.CHEVRON))
    )

const look = {
  [ViewMode.LIST]: { size: Metric.LIST_ROW, role: "rowgroup", row: listRow, waiting: "row" },
  [ViewMode.ICON]: { size: Metric.ICON_LINE, role: "presentation", row: iconRow, waiting: "option" },
  [ViewMode.COLUMN]: { size: Metric.COLUMN_ROW, role: "group", row: columnRow, waiting: "option" }
} as const

const notice = (h: H, finder: FinderModel, pane: Pane) => {
  if (pane.problem !== null) {
    return h.div
      .class("notice")
      .attrs({ role: "alert" })
      .children(
        h.strong("This folder cannot be opened"),
        h.p(pane.problem),
        h.button
          .class("button")
          .attrs({ type: "button" })
          .on("click", FinderMessage.Acted({ action: Action.REFRESH }))
          .children("Try Again")
      )
  }
  if (IsLoading(pane) && RowCount(pane) === 0) {
    return h.div.class("notice").attrs({ role: "status" }).children(h.span.class("spinner"), h.p("Loading…"))
  }
  if (RowCount(pane) > 0) return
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

/** Above this, a painted background grows too tall for browsers to draw sharply, so each row paints its own stripe. */
const stripeLimit = 500

/** One folder's rows. Only the ones in sight exist in the page. */
const paneOf = (h: H, scene: Scene, at: number, pane: Pane) => {
  const { finder } = scene
  const { role, row: draw, size, waiting } = look[finder.mode]
  const { reveal } = finder
  return VirtualList(h, {
    key: String(pane.serial),
    props: {
      count: RowCount(pane),
      itemSize: size,
      measure: false,
      overscan: finder.mode === ViewMode.ICON ? 3 : 12,
      initialCount: 40,
      dataset: `${finder.mode}:${pane.serial}`,
      ...(reveal && at === finder.active
        ? {
            scrollTo: {
              target: { _tag: "Index" as const, index: reveal.index },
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
            .class("viewport", RowCount(pane) === 0 && "bare", RowCount(pane) > stripeLimit && "long")
            .attrs({ role })
            .on("click", () => FinderMessage.ClickedBlank({ pane: at }))
            // The menu that a right click opens is then about the folder itself.
            .on("mousedown", ({ button, ctrl }) =>
              button === 2 || (ctrl && apple()) ? FinderMessage.ClickedBlank({ pane: at }) : undefined
            )
            .onMount(
              WatchSize().pipe(
                Mount.map(({ height, width }) =>
                  FinderMessage.Measured(
                    finder.mode === ViewMode.ICON
                      ? GridOf({ width, height }, Metric.ICON_WIDTH, Metric.ICON_LINE)
                      : { lane: 1, line: Math.max(Math.floor(height / size), 1) }
                  )
                )
              )
            )
        )
        .children(
          part.list(h.div.class("lines")).children(
            part.items.map((index) => {
              const row = RowAt(pane, index)
              const element = row
                ? draw(h, scene, at, pane, row, index)
                : h.div
                    .key(`${pane.serial}:${index}`)
                    .class("row", "waiting", index % 2 === 1 && "odd")
                    .attrs({ role: waiting, "aria-busy": "true" })
              return part.item({ element, index })
            })
          )
        )
  })
}

const column = [
  { field: SortField.NAME, label: "Name", cell: "cell-name" },
  { field: SortField.MODIFIED, label: "Date Modified", cell: "cell-date" },
  { field: SortField.SIZE, label: "Size", cell: "cell-size" },
  { field: SortField.KIND, label: "Kind", cell: "cell-kind" }
] as const

const headerOf = (h: H, { arrangement }: FinderModel) =>
  h.div
    .class("head")
    .attrs({ role: "row" })
    .children(
      column.map(({ cell, field, label }) => {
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
                h.span.class("cut").children(label),
                on && h.span.class("sort", down && "down").children(GlyphIcon(h, Glyph.CHEVRON))
              )
          )
      })
    )

/** The last column of column view describes the one chosen file. */
const summary = (h: H, row: Row) =>
  row.kind === RowKind.OBJECT &&
  h.div
    .key("summary")
    .class("column", "summary")
    .onMount(ShowColumn())
    .children(
      h.span.class("thumb").children(KindIcon(h, IconOf(row))),
      h.strong.class("summary-name").children(row.name),
      h.p(`${row.label} — ${SizeText(row.size)}`),
      h.p.class("dim").children(row.modified.label),
      h.button
        .class("button")
        .attrs({ type: "button" })
        .on("click", FinderMessage.Acted({ action: Action.LOOK }))
        .children("Quick Look")
    )

export const Files = Html.component({
  name: "Files",
  model: Schema.Struct({
    menu: Schema.Boolean,
    over: Schema.NullOr(Schema.String),
    draft: Schema.NullOr(Schema.String)
  }),
  message: Message,
  reads: { finder: Finder }
}).make({
  init: () => ({ menu: false, over: null, draft: null }),
  update: ($, message) => {
    switch (message._tag) {
      case "ToggledMenu":
        return $.evolve({ menu: message.open })
      case "Hovered":
        return $.evolve({ over: message.key })
      case "Drafted":
        return $.evolve({ draft: message.name })
      case "Acted":
      case "CanceledRename":
        return $.evolve({ draft: null }).send(Finder, message)
      case "DroppedRow":
      case "PickedFile":
        return $.evolve({ over: null }).send(Finder, message)
      default:
        return $.send(Finder, message)
    }
  },
  view: (h, { draft, menu, over }) => {
    const { finder } = h.reads
    const { choice, history, mode, rename } = finder
    const scene: Scene = { finder, draft, over }
    const pane = ActivePane(finder)
    if (!pane) return h.div.class("files")
    const group = MenuOf(finder)
    const token = `${history.index}:${history.entry.length}:${pane.serial}:${rename === null}:${finder.sheet === null}`
    const only = OnlyRow(choice)

    const body = {
      [ViewMode.LIST]: () => [
        headerOf(h, finder),
        h.div.class("sheet").children(paneOf(h, scene, 0, pane), notice(h, finder, pane))
      ],
      [ViewMode.ICON]: () => [h.div.class("sheet").children(paneOf(h, scene, 0, pane), notice(h, finder, pane))],
      [ViewMode.COLUMN]: () => [
        ...finder.pane.map((one, at) =>
          dropInto(h.div.key(String(one.serial)), one.target.location, `pane:${one.serial}`)
            .class("column", over === `pane:${one.serial}` && "over")
            .onMount(ShowColumn())
            .children(paneOf(h, scene, at, one), notice(h, finder, one))
        ),
        only && summary(h, only)
      ]
    }[mode]()

    return ContextMenu(h, {
      props: { open: menu, items: group.flat() },
      onEmit: {
        RequestedOpen: () => Local.ToggledMenu({ open: true }),
        RequestedClose: () => Local.ToggledMenu({ open: false }),
        Picked: ({ value }) => {
          const action = Object.values(Action).find((one) => one === value)
          return action && FinderMessage.Acted({ action })
        },
        Highlighted: () => undefined,
        Settled: () => undefined
      },
      view: (part) =>
        FileDrop(h, {
          props: { multiple: true, disabled: mode === ViewMode.COLUMN },
          onEmit: {
            Picked: ({ files }) => FinderMessage.PickedFile({ file: files, location: null }),
            Rejected: () => undefined
          },
          view: (drop) =>
            h.section.class("files-frame", menu && "held").children(
              part
                .trigger(
                  drop.root(
                    h.div
                      .class("files", mode, drop.dragOver && over === null && "dropping")
                      .attrs({
                        role: mode === ViewMode.LIST ? "grid" : "listbox",
                        tabindex: "0",
                        "aria-label": "Files",
                        "aria-multiselectable": "true",
                        ...(mode === ViewMode.LIST ? { "aria-rowcount": String(RowCount(pane) + 1) } : {}),
                        ...(choice.cursor === null ? {} : { "aria-activedescendant": rowId(pane, choice.cursor) })
                      })
                      .on(
                        "keydown",
                        (press) => {
                          if (press.editable || press.composing) return
                          const intent = ResolveKey(press, finder.typed !== "")
                          switch (intent?._tag) {
                            case "Act":
                              return FinderMessage.Acted({ action: intent.action })
                            case "Step":
                              return FinderMessage.Stepped({ step: intent.step, extend: intent.extend })
                            case "Type":
                              return FinderMessage.Typed({ text: intent.text })
                          }
                        },
                        { preventDefault: true }
                      )
                      .onMount(KeepFocus({ token }))
                  )
                )
                .children(body),
              part
                .positioner(h.div.class("menu-place"))
                .children(
                  part
                    .popup(h.div.class("menu"))
                    .children(
                      group.flatMap((list, at) => [
                        at > 0 && part.separator(h.div.key(`line-${at}`).class("menu-line")),
                        ...list.map(({ label, value }) =>
                          part
                            .item({ element: h.div.key(value).class("menu-item"), value })
                            .children(label, h.span.class("menu-hint").children(HintOf(value)))
                        )
                      ])
                    )
                )
            )
        })
    })
  }
})
