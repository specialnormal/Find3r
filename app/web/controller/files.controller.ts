import { Effect, Schema, Stream } from "effect"
import { Component, Mount } from "effect/ui"
import { Html } from "effect/ui/html"
import { ContextMenu, FileDrop, Menu } from "effect/ui/kit"

import { IconBox, LineSize } from "@/client/config/grid.config"
import { Action } from "@/client/config/keyboard.config"
import { PickMenu, PickMenuText } from "@/client/config/menu.config"
import { HintOf, MenuOf, type MenuItem } from "@/client/usecase/action.usecase"
import { Finder } from "@/client/usecase/finder.usecase"
import { SizeText } from "@/client/usecase/format.usecase"
import { SectionIn } from "@/client/usecase/grid.usecase"
import { ResolveKey } from "@/client/usecase/keyboard.usecase"
import { PickedFrom, PickOf } from "@/client/usecase/menu.usecase"
import { IconOf } from "@/client/usecase/preview.usecase"
import { ChoiceCount, OnlyRow } from "@/client/usecase/selection.usecase"
import { ActivePane, FinderMessage, type FinderModel } from "@/client/usecase/state.usecase"
import { RowKind } from "@/shared/config/listing.config"
import { ViewMode } from "@/shared/config/look.config"
import type { Row } from "@/shared/dto/object.dto"

import { Gallery } from "./gallery.controller"
import { Glyph, GlyphIcon, KindIcon } from "./icon.controller"
import { PickList } from "./menu.controller"
import { HeadingOf, NoticeIn, PaneOf } from "./pane.controller"
import { DropInto, FilesLocal, FilesMessage, RowId, Unheard, type FilesHelper, type Scene } from "./row.controller"

/** Someone who writes, or who sets something in a panel, keeps the keyboard there. */
const isBusy = (node: Element | null) =>
  node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement || Boolean(node?.closest('[role="dialog"]'))

const Care = Schema.Struct({
  /** Changes whenever the focus has to come back to the files. */
  token: Schema.String,
  /** The active column and what comes after it. Null in the other views. */
  sight: Schema.NullOr(Schema.Struct({ at: Schema.Int, name: Schema.String }))
})

/** Keeps the keyboard in the files, unless the user is busy somewhere else, and the active column in sight. */
const TendFiles = Mount.make("TendFiles", { args: Care.fields }, (node: HTMLElement, start, changes) => {
  const take = () => {
    if (!isBusy(node.ownerDocument.activeElement)) node.focus({ preventScroll: true })
  }
  const show = ({ sight }: typeof Care.Type) => {
    if (!sight) return
    // The column after it comes along where there is room, because the active one is shown last.
    for (const at of [sight.at + 1, sight.at]) {
      node.children[at]?.scrollIntoView({ inline: "nearest", block: "nearest" })
    }
  }
  let seen = start
  return Effect.andThen(
    Effect.sync(() => {
      take()
      show(start)
    }),
    Stream.runForEach(changes, (next) =>
      Effect.sync(() => {
        if (next.token !== seen.token) take()
        if (next.sight?.name !== seen.sight?.name) show(next)
        seen = next
      })
    )
  ).pipe(Effect.as(Component.noop))
})

/** The last column of column view describes the one chosen file. */
const summary = (h: FilesHelper, row: Row) =>
  row.kind === RowKind.OBJECT &&
  h.div
    .key("summary")
    .class("column", "summary")
    .on("keydown", Unheard)
    .attrs({ role: "group", "aria-label": "Details" })
    .children(
      h.span.class("thumb").children(KindIcon(h, IconOf(row))),
      h.strong.class("summary-name").children(row.name),
      h.p(`${row.label} — ${SizeText(row.size)}`),
      h.p.class("dim").children(row.modified.label),
      row.addressable &&
        h.button
          .class("button")
          .attrs({ type: "button" })
          .on("click", FinderMessage.Acted({ action: Action.LOOK }))
          .children("Quick Look")
    )

const submenu = [PickMenu.GROUP, PickMenu.SORT] as const

/** Picking an item. Get Info and View Options close by their own key or button, never by the item that shows them. */
const pickedItem = (finder: FinderModel, value: string) => {
  const action = Object.values(Action).find((one) => one === value)
  const open = (action === Action.INFO && finder.info) || (action === Action.VIEW_OPTION && finder.option)
  return action && !open ? FinderMessage.Acted({ action }) : undefined
}

export const Files = Html.component({
  name: "Files",
  model: Schema.Struct({
    menu: Schema.Boolean,
    /** The submenu that is open. */
    pick: Schema.NullOr(Schema.String),
    over: Schema.NullOr(Schema.String)
  }),
  message: FilesMessage,
  reads: { finder: Finder }
}).make({
  init: () => ({ menu: false, pick: null, over: null }),
  update: ($, message) => {
    switch (message._tag) {
      case "ToggledMenu":
        return $.evolve({ menu: message.open, pick: null })
      case "ToggledPick":
        return $.evolve({ pick: message.menu })
      case "Hovered":
        return $.evolve({ over: message.key })
      case "DroppedRow":
      case "PickedFile":
        return $.evolve({ over: null }).send(Finder, message)
      default:
        return $.send(Finder, message)
    }
  },
  view: (h, { menu, over, pick }) => {
    const { finder } = h.reads
    const { active, choice, detail, history, iconSize, mode, rename } = finder
    const scene: Scene = { finder, over }
    const pane = ActivePane(finder)
    if (!pane) return h.div.class("files")
    const group = MenuOf(finder)
    const blank = ChoiceCount(choice) === 0
    const only = OnlyRow(choice)
    const next = finder.pane[active + 1]
    const section = SectionIn(finder, pane)
    const care: typeof Care.Type = {
      token: [
        history.index,
        history.entry.length,
        pane.serial,
        mode,
        finder.arrangement.group,
        finder.arrangement.field,
        finder.arrangement.order,
        rename === null,
        finder.looking,
        finder.sheet === null
      ].join(":"),
      sight:
        mode === ViewMode.COLUMN
          ? { at: active, name: `${pane.serial}:${next?.serial ?? (only?.kind === RowKind.OBJECT ? only.key : "")}` }
          : null
    }

    const sheet = () => h.div.class("sheet").children(PaneOf(h, scene, 0, pane), NoticeIn(h, finder, pane))
    const body = {
      [ViewMode.LIST]: () => [HeadingOf(h, finder), sheet()],
      [ViewMode.ICON]: () => [sheet()],
      [ViewMode.GALLERY]: () => [
        section.rowCount > 0 && Gallery(h, { key: "gallery" }),
        h.div.class("sheet", "strip").children(PaneOf(h, scene, 0, pane), NoticeIn(h, finder, pane))
      ],
      [ViewMode.COLUMN]: () => [
        ...finder.pane.map((one, at) =>
          DropInto(h.div.key(String(one.serial)), finder.carry, one.target.location, `pane:${one.serial}`)
            .class("column", at === active && "active", over === `pane:${one.serial}` && "over")
            .children(PaneOf(h, scene, at, one), NoticeIn(h, finder, one))
        ),
        detail && only && summary(h, only)
      ]
    }[mode]()

    const items = [
      ...group.flat(),
      ...(blank ? submenu.map((value) => ({ value, label: PickMenuText[value], disabled: false })) : [])
    ]

    return ContextMenu(h, {
      props: { open: menu, items },
      onEmit: {
        RequestedOpen: () => FilesLocal.ToggledMenu({ open: true }),
        RequestedClose: () => FilesLocal.ToggledMenu({ open: false }),
        Picked: ({ value }) => pickedItem(finder, value),
        Highlighted: () => undefined,
        Settled: () => undefined
      },
      view: (part) => {
        const plain = ({ label, value }: MenuItem) =>
          part
            .item({ element: h.div.key(value).class("menu-item"), value })
            .children(
              h.span.class("menu-text").children(label),
              h.span.class("menu-hint").attrs({ "aria-hidden": "true" }).children(HintOf(value))
            )
        const nested = (value: PickMenu) => {
          const offer = PickOf(finder, value)
          return Menu(h, {
            key: value,
            props: {
              open: menu && pick === value,
              parentItem: value,
              items: offer.flat().map(({ checked, label, value: one }) => ({ checked, label, value: one }))
            },
            onEmit: {
              RequestedOpen: () => FilesLocal.ToggledPick({ menu: value }),
              RequestedClose: () => FilesLocal.ToggledPick({ menu: null }),
              Picked: ({ value: one }) => PickedFrom(value, one),
              Highlighted: () => undefined,
              RequestedQuery: () => undefined,
              Settled: () => undefined
            },
            view: (inner) =>
              h.div.children(
                part
                  .item({ element: inner.submenuTrigger(h.div.class("menu-item")), value })
                  .children(h.span.class("menu-text").children(PickMenuText[value]), GlyphIcon(h, Glyph.CHEVRON)),
                inner
                  .positioner(h.div.class("menu-place"))
                  .children(
                    inner
                      .popup(h.div.class("menu").attrs({ "aria-label": PickMenuText[value] }))
                      .children(PickList(h, inner, offer))
                  )
              )
          })
        }
        const menuLine = (at: number) => at > 0 && part.separator(h.div.key(`line-${at}`).class("menu-line"))
        return FileDrop(h, {
          props: { multiple: true, disabled: mode === ViewMode.COLUMN },
          onEmit: {
            Picked: ({ files }) => FinderMessage.PickedFile({ file: files, location: null }),
            Rejected: () => undefined
          },
          view: (drop) =>
            h.section
              .class("files-frame", menu && "held")
              .style({
                "--row": `${LineSize.ROW}px`,
                "--art": `${IconBox[iconSize].art}px`,
                "--lane": String(section.lane ?? 1)
              })
              .children(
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
                          ...(mode === ViewMode.LIST ? { "aria-rowcount": String(section.line + 1) } : {}),
                          ...(choice.cursor === null ? {} : { "aria-activedescendant": RowId(pane, choice.cursor) })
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
                        .onMount(TendFiles(care))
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
                          menuLine(at),
                          ...(blank && at === group.length - 1 ? submenu.map(nested) : []),
                          ...list.map(plain)
                        ])
                      )
                  )
              )
        })
      }
    })
  }
})
