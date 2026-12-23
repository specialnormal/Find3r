import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Html } from "effect/ui/html"

import { Action } from "@/client/config/keyboard.config"
import { CanDo } from "@/client/usecase/action.usecase"
import { FailureText } from "@/client/usecase/failure.usecase"
import { Finder } from "@/client/usecase/finder.usecase"
import { ItemText, SizeText } from "@/client/usecase/format.usecase"
import { SubjectOf } from "@/client/usecase/info.usecase"
import {
  EndText,
  GalleryLogic,
  IconOf,
  IsPreviewMessage,
  IsUnsettled,
  ReasonOf
} from "@/client/usecase/preview.usecase"
import { OnlyRow } from "@/client/usecase/selection.usecase"
import { ActivePlace, FinderMessage, RefOf } from "@/client/usecase/state.usecase"
import { RowKind } from "@/shared/config/listing.config"
import { PreviewBound } from "@/shared/config/preview.config"
import { DisplayName } from "@/shared/dto/key.dto"

import { KindIcon } from "./icon.controller"
import { PreviewIn } from "./preview.controller"
import { Unheard } from "./row.controller"

/** The picture or text of one file, or a large icon and the reason why there is none. */
const GalleryBody = Html.component(GalleryLogic, { message: Finder.receives }).make({
  update: ($, message) => (IsPreviewMessage(message) ? $.model : $.send(Finder, message)),
  view: (h, trial) => {
    const { body, preview } = h.queries
    const name = DisplayName(h.props.ref.key)
    const icon = KindIcon(h, IconOf({ kind: RowKind.OBJECT, name }))
    const say = (text: string, look = false) =>
      h.div.class("look-none").children(
        icon,
        h.p.attrs({ role: "status" }).children(text),
        h.div.class("gallery-act").children(
          look &&
            h.button
              .class("button")
              .attrs({ type: "button" })
              .on("click", FinderMessage.Acted({ action: Action.LOOK }))
              .children("Quick Look"),
          h.button
            .class("button")
            .attrs({ type: "button" })
            .on("click", FinderMessage.Acted({ action: Action.DOWNLOAD }))
            .children("Download")
        )
      )
    if (AsyncResult.isFailure(preview)) {
      const failure = AsyncResult.error(preview)
      return say(failure._tag === "Some" ? FailureText(failure.value) : "This file cannot be shown.")
    }
    if (!AsyncResult.isSuccess(preview)) return h.div.class("look-none").children(icon)
    const reason = ReasonOf(preview.value)
    if (reason) return say(reason.text, reason.look)
    if (trial.end !== null) return say(EndText[trial.end])
    if (IsUnsettled(trial, body)) return h.div.class("look-none").children(icon)
    if (AsyncResult.isFailure(body)) return say(EndText.unreadable)
    if (!AsyncResult.isSuccess(body)) return h.div.class("look-none").children(icon)
    return (
      PreviewIn(h, { name, preview: preview.value, body: body.value, bound: PreviewBound.GALLERY }) ??
      say(EndText.unreadable)
    )
  }
})

/** The large part of the gallery: the selected item, above the strip. */
export const Gallery = Html.component({
  name: "GalleryPanel",
  model: Schema.Null,
  message: Finder.receives,
  reads: { finder: Finder }
}).make({
  init: () => null,
  update: ($, message) => $.send(Finder, message),
  view: (h) => {
    const { finder } = h.reads
    const row = OnlyRow(finder.choice)
    const place = ActivePlace(finder)
    const panel = h.div.class("gallery").on("keydown", Unheard).attrs({ role: "group", "aria-label": "Preview" })
    if (!row || !place) {
      const subject = SubjectOf(finder)
      return panel.children(
        h.div
          .class("look-none", "dim")
          .children(subject?._tag === "Many" ? `${ItemText(subject.count)} selected` : "Select an item to see it here.")
      )
    }
    const fact = row.kind === RowKind.OBJECT ? `${row.label} — ${SizeText(row.size)} — ${row.modified.label}` : "Folder"
    return panel.children(
      row.kind === RowKind.OBJECT && row.addressable
        ? GalleryBody(h, { key: row.key, props: { ref: RefOf(place, row) } })
        : h.div.class("look-none").children(
            KindIcon(h, IconOf(row)),
            CanDo(finder, Action.OPEN) &&
              h.button
                .class("button")
                .attrs({ type: "button" })
                .on("click", FinderMessage.Acted({ action: Action.OPEN }))
                .children("Open")
          ),
      h.div
        .class("gallery-foot")
        .children(
          h.strong.class("cut").attrs({ title: row.name }).children(row.name),
          h.p.class("dim", "cut").children(fact)
        )
    )
  }
})
