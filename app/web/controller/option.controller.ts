import { Schema } from "effect"
import { Html } from "effect/ui/html"
import { Dialog } from "effect/ui/kit"

import { GroupText, IconSizeText, OrderText, SortText } from "@/client/config/menu.config"
import { Finder } from "@/client/usecase/finder.usecase"
import { OrderChoice, SortChoice } from "@/client/usecase/menu.usecase"
import { FinderMessage } from "@/client/usecase/state.usecase"
import { GroupField } from "@/shared/config/listing.config"
import { IconSize, ViewMode } from "@/shared/config/look.config"

import { Glyph, GlyphIcon } from "./icon.controller"

/** View Options, beside the window. It shows only what changes something in the view that is on. */
export const Option = Html.component({
  name: "OptionPanel",
  model: Schema.Null,
  message: Finder.receives,
  reads: { finder: Finder }
}).make({
  init: () => null,
  update: ($, message) => $.send(Finder, message),
  view: (h) => {
    const { arrangement, detail, iconSize, itemInfo, mode, option } = h.reads.finder
    const choice = <A extends string>(
      id: string,
      label: string,
      value: A,
      text: Readonly<Record<A, string>>,
      every: ReadonlyArray<A>,
      message: (picked: A) => typeof Finder.receives.Type
    ) =>
      h.div
        .key(id)
        .class("option-line")
        .children(
          h.label.attrs({ for: id }).children(label),
          h.select
            .id(id)
            .class("input", "select")
            .value(value)
            .on("change", ({ value: found }) => {
              const picked = every.find((one) => one === found)
              return picked && message(picked)
            })
            .children(every.map((one) => h.option.key(one).attrs({ value: one }).children(text[one])))
        )
    const check = (label: string, checked: boolean, message: (on: boolean) => typeof Finder.receives.Type) =>
      h.label
        .key(label)
        .class("check", "option-check")
        .children(
          h.input
            .attrs({ type: "checkbox" })
            .checked(checked)
            .on("change", ({ checked: on }) => message(on)),
          label
        )
    return Dialog(h, {
      props: { open: option, modal: false, disablePointerDismissal: true },
      onEmit: {
        RequestedOpen: () => undefined,
        RequestedClose: () => FinderMessage.ClosedOption(),
        Settled: () => undefined
      },
      view: (part) =>
        h.div.children(
          option &&
            part.portal(h.div.class("info-layer"))?.children(
              part.popup(h.div.class("info-panel", "option-panel")).children(
                h.div
                  .class("look-head")
                  .children(
                    part
                      .close(h.button.class("quiet").attrs({ "aria-label": "Close" }))
                      .children(GlyphIcon(h, Glyph.CLOSE)),
                    part.title(h.h2.class("cut")).children("View Options")
                  ),
                h.div.class("option-body").children(
                  choice(
                    "option-group",
                    "Group By:",
                    arrangement.group,
                    GroupText,
                    [GroupField.NONE, ...SortChoice],
                    (group) => FinderMessage.PickedGroup({ group })
                  ),
                  choice("option-sort", "Sort By:", arrangement.field, SortText, SortChoice, (field) =>
                    FinderMessage.PickedSort({ field })
                  ),
                  choice("option-order", "Direction:", arrangement.order, OrderText, OrderChoice, (order) =>
                    FinderMessage.PickedOrder({ order })
                  ),
                  mode === ViewMode.ICON &&
                    choice("option-size", "Icon Size:", iconSize, IconSizeText, Object.values(IconSize), (size) =>
                      FinderMessage.PickedIconSize({ iconSize: size })
                    ),
                  mode === ViewMode.ICON &&
                    check("Show item info", itemInfo, (on) => FinderMessage.PickedItemInfo({ on })),
                  mode === ViewMode.COLUMN &&
                    check("Show details column", detail, (on) => FinderMessage.PickedDetail({ on }))
                )
              )
            )
        )
    })
  }
})
