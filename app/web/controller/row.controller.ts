import { Effect, Schema } from "effect"
import { Component, Mount, UiSchema } from "effect/ui"
import type { Html } from "effect/ui/html"

import { CanTake, CarryId, type Carry } from "@/client/usecase/carry.usecase"
import { Finder } from "@/client/usecase/finder.usecase"
import { SizeText, SplitName } from "@/client/usecase/format.usecase"
import type { Pane } from "@/client/usecase/pane.usecase"
import { Inside } from "@/client/usecase/place.usecase"
import { IconOf } from "@/client/usecase/preview.usecase"
import { IsChosen } from "@/client/usecase/selection.usecase"
import { FinderMessage, type FinderModel } from "@/client/usecase/state.usecase"
import { RowKind } from "@/shared/config/listing.config"
import { ViewMode } from "@/shared/config/look.config"
import type { Location, Row } from "@/shared/dto/object.dto"

import { DragEffect, DragType } from "../config/view.config"
import { Glyph, GlyphIcon, KindIcon } from "./icon.controller"

export const FilesLocal = UiSchema.TaggedEnum({
  ToggledMenu: { open: Schema.Boolean },
  /** One submenu of the context menu, or none. */
  ToggledPick: { menu: Schema.NullOr(Schema.String) },
  Hovered: { key: Schema.NullOr(Schema.String) }
})
export const FilesMessage = Schema.Union([Finder.receives, FilesLocal])
export type FilesMessage = typeof FilesMessage.Type
export type FilesHelper = Html.H<FilesMessage>

/** What every part of the file area draws from. */
export interface Scene {
  readonly finder: FinderModel
  /** What files or rows are held over: the key of a row, or `pane:` and the serial of a column. */
  readonly over: string | null
}

/**
 * For parts of the file area with buttons of their own. A key goes to the innermost handler only, so with this one the
 * plain keys stay with the button that has the focus, and mean files only when the file area itself has it.
 */
export const Unheard = () => undefined

export const IsApple = () => /Mac|iPhone|iPad/.test(navigator.userAgent)

/** Selects the name without its extension, as Finder does. */
const EditName = Mount.make("EditName", { args: { end: Schema.Int } }, (field: HTMLInputElement, { end }) =>
  Effect.sync(() => {
    field.focus({ preventScroll: true })
    field.setSelectionRange(0, end)
    return Component.noop
  })
)

export const RowId = ({ serial }: Pane, index: number) => `row-${serial}-${index}`

const renameField = (h: FilesHelper, row: Row, { name, problem }: NonNullable<FinderModel["rename"]>) => {
  const dot = row.kind === RowKind.OBJECT ? row.name.lastIndexOf(".") : -1
  const still = () => undefined
  return h.span.class("rename").children(
    h.input
      .class("rename-field")
      .attrs({
        type: "text",
        "aria-label": `New name for ${row.name}`,
        "aria-invalid": problem === null ? "false" : "true",
        autocomplete: "off",
        spellcheck: "false"
      })
      .value(name)
      .on("input", ({ value }) => FinderMessage.DraftedName({ name: value }))
      .on("keydown", ({ composing, key }) => {
        if (composing) return
        if (key === "Enter") return FinderMessage.SubmittedName({ name })
        return key === "Escape" ? FinderMessage.CanceledRename() : undefined
      })
      .on("blur", () => FinderMessage.SubmittedName({ name }))
      .on("click", still)
      .on("dblclick", still)
      .on("mousedown", still)
      .onMount(EditName({ end: dot > 0 ? dot : row.name.length })),
    problem !== null && h.span.class("rename-problem").attrs({ role: "alert" }).children(problem)
  )
}

const nameOf = (h: FilesHelper, { finder }: Scene, row: Row) => {
  if (finder.rename?.row.key === row.key) return renameField(h, row, finder.rename)
  if (finder.mode === ViewMode.ICON || finder.mode === ViewMode.GALLERY) {
    return h.span.class("caption").children(h.span.class("caption-text").children(row.name))
  }
  const [head, tail] = SplitName(row.name)
  return h.span
    .class("name")
    .attrs({ title: row.name })
    .children(h.span.class("name-head").children(head), tail !== "" && h.span.class("name-tail").children(tail))
}

/** The kinds of drag that a place accepts besides files: the rows of this window, when they may go there. */
export const TakenBy = (carry: Carry | null, location: Location) => (CanTake(carry, location) ? [DragType] : [])
/** The drag itself says which rows it has, never the selection. */
export const LetGo = (target: Location, data: Readonly<Record<string, string>>) =>
  FinderMessage.DroppedRow({ target, id: data[DragType] ?? "" })

export const DropInto = <B extends ReturnType<FilesHelper["div"]["key"]>>(
  target: B,
  carry: Carry | null,
  location: Location,
  key: string,
  /** Takes the drop and does nothing with it, so that it does not go to what lies around this instead. */
  refuses = false
) =>
  target
    .dropTarget({ accepts: [...TakenBy(carry, location), "Files"] })
    .on("dragenter", FilesLocal.Hovered({ key: refuses ? null : key }))
    .on("dragleave", FilesLocal.Hovered({ key: null }))
    .on("drop", ({ data, files }) =>
      refuses
        ? FilesLocal.Hovered({ key: null })
        : files.length > 0
          ? FinderMessage.PickedFile({ file: files, location })
          : LetGo(location, data)
    )

/** What every view's rows share: pressing, opening, dragging, and taking what is dropped on a folder. */
const frameOf = (h: FilesHelper, { finder, over }: Scene, at: number, pane: Pane, row: Row, index: number) => {
  const active = at === finder.active
  const next = finder.pane[at + 1]?.target
  const place = pane.target.location
  const chosen = active && IsChosen(finder.choice, row, index)
  const trail =
    !active &&
    next?._tag === "Folder" &&
    row.kind === RowKind.FOLDER &&
    Inside(place, row).prefix === next.location.prefix
  const base = h.div
    // By what it is and never by where it is, so that a press stays with its row when the rows move.
    .key(`row:${pane.serial}:${row.key}`)
    .id(RowId(pane, index))
    .class(
      "row",
      chosen && "chosen",
      trail && "trail",
      active && finder.choice.cursor === index && "cursor",
      over === row.key && "over",
      index % 2 === 1 && "odd",
      !row.addressable && "unsafe"
    )
    .on("mousedown", ({ alt, button, ctrl, meta, shift }) => {
      const menu = button === 2 || (ctrl && IsApple())
      const plain = button === 0 && !meta && !shift && !ctrl && !alt
      return FinderMessage.PointedRow({ pane: at, row, index, pick: menu || plain })
    })
    .on("click", ({ ctrl, meta, shift }) =>
      FinderMessage.ClickedRow({ pane: at, row, index, extend: shift, toggle: !shift && (IsApple() ? meta : ctrl) })
    )
    .on("dblclick", () => FinderMessage.OpenedRow({ pane: at, row, index }))
    .attrs({
      "aria-selected": chosen ? "true" : "false",
      // The way down to an open column is highlighted but not selected.
      ...(trail ? { "aria-current": "true" } : {}),
      ...(row.addressable ? {} : { title: "This name cannot be reached safely, so it can only be looked at." })
    })
  const moved =
    // A row of a copy may be something else by now.
    finder.rename?.row.key === row.key || !row.addressable || pane.listing?.seen
      ? base
      : base
          .draggable({ [DragType]: CarryId(pane, row) }, { effectAllowed: DragEffect })
          .on("dragstart", () => FinderMessage.DraggedRow({ pane: at, row, index }))
          .on("dragend", () => FinderMessage.EndedDrag())
  return row.kind === RowKind.FOLDER && row.addressable
    ? DropInto(moved, finder.carry, Inside(place, row), row.key, pane.listing?.seen !== undefined)
    : moved
}

const listRow = (h: FilesHelper, scene: Scene, at: number, pane: Pane, row: Row, index: number) => {
  const cell = (name: string) => h.span.class("cell", name).attrs({ role: "gridcell" })
  const object = row.kind === RowKind.OBJECT ? row : undefined
  return frameOf(h, scene, at, pane, row, index)
    .attrs({ role: "row" })
    .children(
      cell("cell-name").children(KindIcon(h, IconOf(row)), nameOf(h, scene, row)),
      cell("cell-date").children(object?.modified.label ?? "--"),
      cell("cell-size").children(object ? SizeText(object.size) : "--"),
      cell("cell-kind").children(object?.label ?? "Folder")
    )
}

const iconRow = (h: FilesHelper, scene: Scene, at: number, pane: Pane, row: Row, index: number) =>
  frameOf(h, scene, at, pane, row, index)
    .attrs({ role: "option", ...(row.addressable ? { title: row.name } : {}) })
    .children(
      h.span.class("thumb").children(KindIcon(h, IconOf(row))),
      nameOf(h, scene, row),
      scene.finder.mode === ViewMode.ICON &&
        scene.finder.itemInfo &&
        row.kind === RowKind.OBJECT &&
        h.span.class("fact").children(SizeText(row.size))
    )

const columnRow = (h: FilesHelper, scene: Scene, at: number, pane: Pane, row: Row, index: number) =>
  frameOf(h, scene, at, pane, row, index)
    .attrs({ role: "option" })
    .children(
      KindIcon(h, IconOf(row)),
      nameOf(h, scene, row),
      row.kind === RowKind.FOLDER && h.span.class("deeper").children(GlyphIcon(h, Glyph.CHEVRON))
    )

/** One row, drawn for its view. */
export const RowOf = {
  [ViewMode.LIST]: listRow,
  [ViewMode.ICON]: iconRow,
  [ViewMode.COLUMN]: columnRow,
  [ViewMode.GALLERY]: iconRow
} as const satisfies Record<ViewMode, typeof listRow>
