import type { Html } from "effect/ui/html"

import { CutText, type PreviewContent } from "@/client/usecase/preview.usecase"
import { PreviewKind, type PreviewBound } from "@/shared/config/preview.config"
import type { Preview } from "@/shared/dto/preview.dto"

import { KindIcon } from "./icon.controller"

interface Shown {
  readonly name: string
  readonly preview: Preview
  readonly body: PreviewContent
  readonly bound: PreviewBound
}

/** The content of a file, for Quick Look and the gallery. The server decided the kind, never the name. */
export const PreviewIn = <M>(h: Html.H<M>, { body, bound, name, preview }: Shown) => {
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
      return h.img.class("look-image").attrs({ src: body.url, alt: name })
    case PreviewKind.VIDEO:
      return h.video.class("look-media").attrs({ src: body.url, controls: "", preload: "metadata", "aria-label": name })
    case PreviewKind.AUDIO:
      return h.div
        .class("look-none")
        .children(
          KindIcon(h, "audio"),
          h.audio.attrs({ src: body.url, controls: "", preload: "metadata", "aria-label": name })
        )
    case PreviewKind.PDF:
      return h.iframe.class("look-pdf").attrs({ src: body.url, title: name })
    case PreviewKind.TEXT:
    case PreviewKind.NONE:
      return
  }
}
