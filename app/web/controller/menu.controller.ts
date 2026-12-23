import { Schema } from "effect"
import { UiSchema, type Component } from "effect/ui"
import { Html } from "effect/ui/html"
import { Menu } from "effect/ui/kit"

import { PickMenu, PickMenuText, ViewText } from "@/client/config/menu.config"
import { Finder } from "@/client/usecase/finder.usecase"
import { PickedFrom, PickOf, type Pick } from "@/client/usecase/menu.usecase"
import { ViewMode } from "@/shared/config/look.config"

import { Glyph, GlyphIcon } from "./icon.controller"

type Part = Component.Headless.Parts<typeof Menu>

/** Radio items with a tick at the chosen one, and a line between the groups. */
export const PickList = <M>(h: Html.H<M>, part: Part, pick: Pick) =>
  pick.map((list, at) =>
    part
      .radioGroup(h.div.key(String(at)).class("menu-list"))
      .children(
        list.map(({ hint, label, value }) =>
          part
            .radioItem({ element: h.div.class("menu-item", "ticked"), value, closeOnClick: true })
            .children(
              h.span
                .class("menu-tick")
                .children(part.radioItemIndicator({ element: h.span, value })?.children(GlyphIcon(h, Glyph.CHECK))),
              h.span.class("menu-text").children(label),
              hint !== "" && h.span.class("menu-hint").attrs({ "aria-hidden": "true" }).children(hint)
            )
        )
      )
  )

export const ViewGlyph = {
  [ViewMode.ICON]: Glyph.ICON,
  [ViewMode.LIST]: Glyph.LIST,
  [ViewMode.COLUMN]: Glyph.COLUMN,
  [ViewMode.GALLERY]: Glyph.GALLERY
} as const satisfies Record<ViewMode, Glyph>

const Local = UiSchema.TaggedEnum({ ToggledMenu: { open: Schema.Boolean } })

/** A toolbar button that opens one of the menus. The one for the view shows the view that is on. */
export const PickButton = Html.component({
  name: "PickButton",
  props: Schema.Struct({ menu: Schema.Enum(PickMenu) }),
  model: Schema.Boolean,
  message: Schema.Union([Finder.receives, Local]),
  reads: { finder: Finder }
}).make({
  init: () => false,
  update: ($, message) => (message._tag === "ToggledMenu" ? message.open : $.send(Finder, message)),
  view: (h, open) => {
    const { finder } = h.reads
    const { menu } = h.props
    const pick = PickOf(finder, menu)
    const text = PickMenuText[menu]
    const chosen =
      menu === PickMenu.VIEW
        ? ViewText[finder.mode].label
        : pick
            .flat()
            .filter(({ checked }) => checked)
            .map(({ label }) => label)
            .join(", ")
    const glyph = {
      [PickMenu.VIEW]: ViewGlyph[finder.mode],
      [PickMenu.GROUP]: Glyph.GROUP,
      [PickMenu.SORT]: Glyph.SORT
    }
    return Menu(h, {
      props: { open, items: pick.flat().map(({ checked, label, value }) => ({ checked, label, value })) },
      onEmit: {
        RequestedOpen: () => Local.ToggledMenu({ open: true }),
        RequestedClose: () => Local.ToggledMenu({ open: false }),
        Picked: ({ value }) => PickedFrom(menu, value),
        Highlighted: () => undefined,
        RequestedQuery: () => undefined,
        Settled: () => undefined
      },
      view: (part) =>
        h.span.class("pick").children(
          part
            .trigger({
              element: h.button.class("tool", "pick-button").attrs({ "aria-label": text, title: `${text}: ${chosen}` })
            })
            .children(
              GlyphIcon(h, glyph[menu]),
              h.span.class("pick-more").attrs({ "aria-hidden": "true" }).children(GlyphIcon(h, Glyph.CHEVRON))
            ),
          part
            .positioner(h.div.class("menu-place"))
            .children(part.popup(h.div.class("menu").attrs({ "aria-label": text })).children(PickList(h, part, pick)))
        )
    })
  }
})
