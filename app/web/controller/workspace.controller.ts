import { Effect, Queue, Schema, Stream } from "effect"
import { Mount, UiSchema } from "effect/ui"
import { Html, HtmlSubscription } from "effect/ui/html"
import { ToasterRelay, ToastProvider } from "effect/ui/kit"

import { ProductName } from "@/client/config/transfer.config"
import { Finder } from "@/client/usecase/finder.usecase"
import { ActivePane, FinderMessage, type FinderModel } from "@/client/usecase/state.usecase"

import { Footer } from "./bar.controller"
import { Files } from "./files.controller"
import { Glyph, GlyphIcon } from "./icon.controller"
import { JobPanel } from "./job.controller"
import { Info, Look } from "./look.controller"
import { Option } from "./option.controller"
import { SheetHost } from "./sheet.controller"
import { Sidebar } from "./sidebar.controller"
import { Toolbar } from "./toolbar.controller"

const Local = UiSchema.TaggedEnum({
  ToggledSidebar: {},
  ClosedSidebar: {},
  ChangedWidth: { narrow: Schema.Boolean }
})

const visitOf = ({ history }: FinderModel) => `${history.index}:${history.entry.length}`

interface Side {
  readonly narrow: boolean
  readonly sidebar: boolean
  readonly seen: string
}
const isOpen = ({ narrow, seen, sidebar }: Side, finder: FinderModel) =>
  sidebar && (!narrow || seen === visitOf(finder))

/**
 * Whether Option is down while something is dragged. A drop does not tell which keys are held, and no key event comes
 * during a drag, so this listens to the drag itself, before any folder takes it.
 */
export const WatchCopy = Mount.makeStream("WatchCopy", {}, (node: HTMLElement) =>
  Stream.callback<boolean>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const tell = ({ altKey }: DragEvent) => {
          Queue.offerUnsafe(queue, altKey)
        }
        node.addEventListener("dragover", tell, { capture: true })
        return tell
      }),
      (tell) => Effect.sync(() => node.removeEventListener("dragover", tell, { capture: true }))
    )
  ).pipe(Stream.changes)
)

/** The window: sidebar, toolbar, files, path and status bars, and everything that opens over them. */
export const Workspace = Html.component({
  name: "Workspace",
  /** `seen` is where the window was when the sidebar opened. On a narrow screen, going elsewhere closes it. */
  model: Schema.Struct({ narrow: Schema.Boolean, sidebar: Schema.Boolean, seen: Schema.String }),
  message: Schema.Union([Finder.receives, Local]),
  reads: { finder: Finder }
}).make({
  init: () => ({ narrow: false, sidebar: true, seen: "" }),
  update: ($, message) => {
    switch (message._tag) {
      case "ToggledSidebar":
        return $.evolve({ sidebar: !isOpen($.model, $.reads.finder), seen: visitOf($.reads.finder) })
      case "ClosedSidebar":
        return $.evolve({ sidebar: false })
      case "ChangedWidth":
        return { narrow: message.narrow, sidebar: !message.narrow, seen: "" }
      default:
        return $.send(Finder, message)
    }
  },
  subscriptions: () => [
    HtmlSubscription.onMediaQuery("(max-width: 720px)", (narrow) => Local.ChangedWidth({ narrow }))
  ],
  view: (h, model) => {
    const { finder } = h.reads
    const { narrow } = model
    const sidebar = isOpen(model, finder)
    const pane = ActivePane(finder)
    const empty = finder.remote?.length === 0
    return ToastProvider(h, {
      props: { limit: 3 },
      view: (toast) =>
        h.div
          .class("window", sidebar && "with-sidebar", narrow && "narrow")
          .onMount(WatchCopy().pipe(Mount.map((copy) => FinderMessage.HeldCopy({ copy }))))
          .children(
            ToasterRelay(h, {}),
            sidebar && narrow && h.div.class("scrim").on("click", Local.ClosedSidebar()),
            sidebar && Sidebar(h, { key: "sidebar" }),
            h.main
              .key("main")
              .class("main")
              .children(
                Toolbar(h, { props: { sidebar }, onEmit: { ToggledSidebar: () => Local.ToggledSidebar() } }),
                h.div.class("stage").children(
                  pane
                    ? Files(h, { key: "files" })
                    : h.div
                        .key("welcome")
                        .class("welcome")
                        .children(
                          h.span.class("gate-mark").children(GlyphIcon(h, Glyph.BUCKET)),
                          h.h2(empty ? `Welcome to ${ProductName}` : "Choose a bucket"),
                          h.p(
                            empty
                              ? "Add an S3 remote to see its buckets and files here."
                              : "Open a bucket in the sidebar to see its files."
                          ),
                          empty &&
                            h.button
                              .class("button", "primary")
                              .attrs({ type: "button" })
                              .on("click", FinderMessage.AskedRemote({ remote: null }))
                              .children("Add Remote…")
                        ),
                  Look(h, { key: "look" }),
                  JobPanel(h, { key: "panel" })
                ),
                Footer(h, {})
              ),
            SheetHost(h, {}),
            Info(h, {}),
            Option(h, {}),
            // The browser saves what these answer. Their address never opens as a page.
            h.div
              .attrs({ hidden: "" })
              .children(
                finder.download.map(({ id, url }) =>
                  h.iframe.key(String(id)).attrs({ src: url, title: "Download", tabindex: "-1" })
                )
              ),
            toast
              .viewport(h.div.class("toast-list"))
              .children(
                toast.toasts.map((one) =>
                  toast
                    .root({ element: h.div.key(one.id).class("toast"), toast: one })
                    .children(
                      toast.title({ element: h.p.class("toast-title"), toast: one }).children(one.title),
                      one.description !== undefined &&
                        toast.description({ element: h.p.class("toast-text"), toast: one }).children(one.description),
                      toast
                        .close({ element: h.button.class("quiet").attrs({ "aria-label": "Dismiss" }), toast: one })
                        .children(GlyphIcon(h, Glyph.CLOSE))
                    )
                )
              )
          )
    })
  }
})
