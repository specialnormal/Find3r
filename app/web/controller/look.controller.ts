import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Html } from "effect/ui/html"
import { Dialog } from "effect/ui/kit"

import { Action } from "@/client/config/keyboard.config"
import { CanDo } from "@/client/usecase/action.usecase"
import { FailureText } from "@/client/usecase/failure.usecase"
import { Finder } from "@/client/usecase/finder.usecase"
import { CountText, SizeText } from "@/client/usecase/format.usecase"
import { CutText, IconOf, InfoLogic, LookLogic } from "@/client/usecase/preview.usecase"
import { OnlyRow } from "@/client/usecase/selection.usecase"
import { ActivePlace, FinderMessage, RefOf } from "@/client/usecase/state.usecase"
import { RowKind } from "@/shared/config/listing.config"
import { PreviewKind } from "@/shared/config/preview.config"
import { DisplayKey, DisplayName } from "@/shared/dto/key.dto"

import { Glyph, GlyphIcon, KindIcon } from "./icon.controller"

/** What Quick Look shows for one object. The server decides the kind from its allow-list, never the name. */
const LookBody = Html.component(LookLogic).make({
  view: (h) => {
    const { body, preview } = h.queries
    const name = DisplayName(h.props.ref.key)
    const say = (text: string, detail?: string) =>
      h.div
        .class("look-none")
        .children(
          KindIcon(h, IconOf({ kind: RowKind.OBJECT, name })),
          h.strong.class("summary-name").children(name),
          h.p.attrs({ role: "status" }).children(text),
          detail !== undefined && h.p.class("dim").children(detail)
        )
    if (AsyncResult.isFailure(preview)) {
      const failure = AsyncResult.error(preview)
      return say(failure._tag === "Some" ? FailureText(failure.value) : "This file cannot be shown.")
    }
    if (!AsyncResult.isSuccess(preview)) return h.div.class("look-none").children(h.span.class("spinner"))
    const found = preview.value
    if (found.kind === PreviewKind.NONE) {
      return say("No preview for this kind of file.", `${SizeText(found.size)} · Download it to open it.`)
    }
    if (AsyncResult.isFailure(body)) return say("The preview could not be loaded.")
    if (!AsyncResult.isSuccess(body)) return h.div.class("look-none").children(h.span.class("spinner"))
    const shown = body.value
    if (shown._tag === "Text") {
      const cut = CutText(found)
      return h.div
        .class("look-text")
        .children(
          h.pre.attrs({ tabindex: "0", "aria-label": name }).children(shown.text === "" ? "(empty file)" : shown.text),
          cut !== null && h.p.class("look-cut").children(cut)
        )
    }
    switch (found.kind) {
      case PreviewKind.IMAGE:
        return h.img.class("look-image").attrs({ src: shown.url, alt: name })
      case PreviewKind.VIDEO:
        return h.video
          .class("look-media")
          .attrs({ src: shown.url, controls: "", preload: "metadata", "aria-label": name })
      case PreviewKind.AUDIO:
        return h.div
          .class("look-none")
          .children(
            KindIcon(h, "audio"),
            h.audio.attrs({ src: shown.url, controls: "", preload: "metadata", "aria-label": name })
          )
      case PreviewKind.PDF:
        return h.iframe.class("look-pdf").attrs({ src: shown.url, title: name })
      case PreviewKind.TEXT:
        return say("The preview could not be loaded.")
    }
  }
})

/**
 * Quick Look. The focus stays in the file list, so the arrow keys move to the next file while the panel is open, as on
 * the Mac.
 */
export const Look = Html.component({
  name: "LookPanel",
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
    if (!finder.looking || !row || !place) return h.div
    return h.div.class("look-layer").children(
      h.div
        .class("look")
        .attrs({ role: "dialog", "aria-label": `Quick Look: ${row.name}` })
        .on("keydown", ({ key }) => (key === "Escape" ? FinderMessage.ClosedLook() : undefined), {
          preventDefault: true
        })
        .children(
          h.div.class("look-head").children(
            h.button
              .class("quiet")
              .attrs({ type: "button", "aria-label": "Close Quick Look", title: "Close (Space)" })
              .on("click", FinderMessage.ClosedLook())
              .children(GlyphIcon(h, Glyph.CLOSE)),
            h.h2.class("cut").attrs({ title: row.name }).children(row.name),
            h.button
              .class("quiet")
              .attrs({ type: "button", "aria-label": "Download", title: "Download" })
              .disabled(!CanDo(finder, Action.DOWNLOAD))
              .on("click", FinderMessage.Acted({ action: Action.DOWNLOAD }))
              .children(GlyphIcon(h, Glyph.DOWNLOAD))
          ),
          row.kind === RowKind.FOLDER
            ? h.div
                .class("look-none")
                .children(KindIcon(h, "folder"), h.strong.class("summary-name").children(row.name), h.p("Folder"))
            : LookBody(h, { key: row.key, props: { ref: RefOf(place, row) } })
        )
    )
  }
})

const InfoBody = Html.component(InfoLogic).make({
  view: (h) => {
    const { detail } = h.queries
    if (AsyncResult.isFailure(detail)) {
      const failure = AsyncResult.error(detail)
      return h.p
        .class("problem")
        .attrs({ role: "alert" })
        .children(failure._tag === "Some" ? FailureText(failure.value) : "This item cannot be read.")
    }
    if (!AsyncResult.isSuccess(detail)) return h.p.attrs({ role: "status" }).children("Loading…")
    const found = detail.value
    const { bucket, key } = found.ref
    const line = (term: string, value: string) => h.div.key(term).class("info-line").children(h.dt(term), h.dd(value))
    const where = `${bucket}/${DisplayKey(key)}`
    if (found._tag === "Folder") {
      return h.dl
        .class("info")
        .children(
          line("Kind", "Folder"),
          line("Where", where),
          line(
            "Marker",
            found.marker
              ? "An empty object keeps this folder."
              : "None. The folder disappears when its last file is removed."
          )
        )
    }
    const extra = Object.entries(found.metadata)
    return h.dl.class("info").children(
      line("Kind", found.contentType),
      line("Size", `${SizeText(found.size)} (${CountText(found.size)} bytes)`),
      line("Where", where),
      line("Modified", found.modified.label),
      line("ETag", found.etag),
      found.storageClass !== null && line("Storage class", found.storageClass),
      extra.map(([name, value]) => line(`Metadata: ${name}`, value)),
      found.race &&
        h.p
          .class("alert-note")
          .children(
            "This provider has not proven that it can refuse a late change, so replacing or moving this file cannot rule out another program writing it at the same moment."
          )
    )
  }
})

/** Get Info, beside the window rather than over it. */
export const Info = Html.component({
  name: "InfoPanel",
  model: Schema.Null,
  message: Finder.receives,
  reads: { finder: Finder }
}).make({
  init: () => null,
  update: ($, message) => $.send(Finder, message),
  view: (h) => {
    const { info } = h.reads.finder
    return Dialog(h, {
      props: { open: info !== null, modal: false, disablePointerDismissal: true },
      onEmit: {
        RequestedOpen: () => undefined,
        RequestedClose: () => FinderMessage.ClosedInfo(),
        Settled: () => undefined
      },
      view: (part) =>
        h.div.children(
          info &&
            part
              .portal(h.div.class("info-layer"))
              ?.children(
                part
                  .popup(h.div.class("info-panel"))
                  .children(
                    h.div
                      .class("look-head")
                      .children(
                        part
                          .close(h.button.class("quiet").attrs({ "aria-label": "Close" }))
                          .children(GlyphIcon(h, Glyph.CLOSE)),
                        part.title(h.h2.class("cut")).children(`${DisplayName(info.key)} Info`)
                      ),
                    InfoBody(h, { key: info.key, props: { ref: info } })
                  )
              )
        )
    })
  }
})
