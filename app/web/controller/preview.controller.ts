import type { Html } from "effect/ui/html"

import { CutText, PreviewMessage, type PreviewContent } from "@/client/usecase/preview.usecase"
import { PreviewKind, type PreviewBound } from "@/shared/config/preview.config"
import type { Preview } from "@/shared/dto/preview.dto"

import { KindIcon } from "./icon.controller"

interface Shown {
  readonly name: string
  readonly preview: Preview
  readonly body: PreviewContent
  readonly bound: PreviewBound
}

/**
 * The content of a file, for Quick Look and the gallery. The server decided the kind, never the name. An element that
 * loads its address itself tells only that something went wrong, and a frame not even that.
 */
export const PreviewIn = <M>(h: Html.H<M | PreviewMessage>, { body, bound, name, preview }: Shown) => {
  const missed = PreviewMessage.cases.Missed.make({ version: preview.version })
  if (body._tag === "Text") {
    const cut = CutText(preview, bound)
    return h.div
      .class("look-text")
      .children(
        h.pre.attrs({ tabindex: "0", "aria-label": name }).children(body.text === "" ? "(empty file)" : body.text),
        cut !== null && h.p.class("look-cut").children(cut)
      )
  }
  switch (preview.kind) {
    case PreviewKind.IMAGE:
      return h.img.class("look-image").attrs({ src: body.url, alt: name }).on("error", missed)
    case PreviewKind.VIDEO:
      return h.video
        .class("look-media")
        .attrs({ src: body.url, controls: "", preload: "metadata", "aria-label": name })
        .on("error", missed)
    case PreviewKind.AUDIO:
      return h.div
        .class("look-none")
        .children(
          KindIcon(h, "audio"),
          h.audio.attrs({ src: body.url, controls: "", preload: "metadata", "aria-label": name }).on("error", missed)
        )
    case PreviewKind.PDF:
      return h.iframe
        .class("look-pdf")
        .attrs({ src: body.url, title: name })
        .on("load", PreviewMessage.cases.Loaded.make({ version: preview.version }))
    case PreviewKind.TEXT:
    case PreviewKind.NONE:
      return
  }
}
