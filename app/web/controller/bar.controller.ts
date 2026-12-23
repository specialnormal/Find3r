import { Schema } from "effect"
import { Html } from "effect/ui/html"

import { SearchScope } from "@/client/config/finder.config"
import { Action } from "@/client/config/keyboard.config"
import { Finder } from "@/client/usecase/finder.usecase"
import { LaterText, LostText, PartialOf, StatusText } from "@/client/usecase/format.usecase"
import { PlaceName, Trail } from "@/client/usecase/place.usecase"
import { ActivePane, ActivePlace, CheckState, FinderMessage } from "@/client/usecase/state.usecase"
import { NoticeOf } from "@/client/usecase/status.usecase"
import { RemoteState } from "@/shared/config/remote.config"

import { Glyph, GlyphIcon, KindIcon } from "./icon.controller"
import { LetGo, TakenBy } from "./row.controller"

/** Path bar and status bar. */
export const Footer = Html.component({
  name: "Footer",
  model: Schema.Null,
  message: Finder.receives,
  reads: { finder: Finder }
}).make({
  init: () => null,
  update: ($, message) => $.send(Finder, message),
  view: (h) => {
    const { finder } = h.reads
    const { choice, online, remote, status } = finder
    const pane = ActivePane(finder)
    const place = ActivePlace(finder)
    const home = remote?.find(({ id }) => id === place?.remoteId)
    const setting = home?.state === RemoteState.READY ? home.setting : undefined
    const trail = place ? Trail(place) : []
    const part = pane && PartialOf(pane)
    const notice = NoticeOf(status, home)
    const link = (label: string, message: typeof Finder.receives.Type) =>
      h.button.class("link").attrs({ type: "button" }).on("click", message).children(label)

    return h.footer.class("footer").children(
      place &&
        h.nav
          .class("path")
          .attrs({ "aria-label": "Path" })
          .children(
            h.span
              .class("path-item", "path-home")
              .children(GlyphIcon(h, Glyph.SERVER), h.span.class("cut").children(setting?.name ?? "Remote")),
            trail.map((step, at) =>
              h.span
                .key(step.prefix)
                .class("path-step")
                .children(
                  h.span.class("path-line").attrs({ "aria-hidden": "true" }).children(GlyphIcon(h, Glyph.CHEVRON)),
                  h.button
                    .class("path-item")
                    .attrs({
                      type: "button",
                      title: PlaceName(step),
                      "aria-current": at === trail.length - 1 ? "location" : "false"
                    })
                    .on("click", FinderMessage.ChosePlace({ location: step }))
                    .dropTarget({ accepts: TakenBy(finder.carry, step) })
                    .on("drop", ({ data }) => LetGo(step, data))
                    .children(
                      at === 0 ? GlyphIcon(h, Glyph.BUCKET) : KindIcon(h, "folder"),
                      h.span.class("cut").children(PlaceName(step))
                    )
                )
            )
          ),
      h.div.class("status").children(
        h.span
          .class("status-side")
          .children(
            !online && [
              h.span.class("offline").attrs({ role: "status" }).children(h.span.class("dot"), "Reconnecting…"),
              link("Try Now", FinderMessage.AskedReconnect())
            ]
          ),
        h.span
          .class("status-main")
          .attrs({ role: "status" })
          .children(
            h.span.class("cut").children(pane ? StatusText(pane, choice) : ""),
            part?.partial && h.span.class("tag").children("Partial"),
            part?.later && h.span.class("cut", "later").attrs({ title: LaterText }).children(LaterText),
            part?.more && link("Load More", FinderMessage.AskedMore()),
            finder.check?.state === CheckState.LOST && [
              h.span.class("lost").attrs({ title: LostText.full }).children(LostText.short),
              // Reading the folder again checks the selection as well.
              !part?.retry && link("Try Again", FinderMessage.AskedCheck())
            ],
            part?.retry && link("Try Again", FinderMessage.Acted({ action: Action.REFRESH })),
            part?.search &&
              finder.search.scope !== SearchScope.PREFIX &&
              link("Search by Prefix", FinderMessage.ChangedScope({ scope: SearchScope.PREFIX }))
          ),
        h.span
          .class("status-side", "end")
          .children(
            notice.map(({ full, short }) =>
              h.span
                .key(short)
                .class("caution")
                .attrs({ title: full, role: "note", "aria-label": full })
                .children(GlyphIcon(h, Glyph.WARNING), h.span.class("cut").children(short))
            )
          )
      )
    )
  }
})
