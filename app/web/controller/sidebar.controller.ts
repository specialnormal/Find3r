import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Menu } from "effect/ui/kit"

import { Action } from "@/client/config/keyboard.config"
import { HintOf } from "@/client/usecase/action.usecase"
import { FailureText } from "@/client/usecase/failure.usecase"
import { Finder } from "@/client/usecase/finder.usecase"
import { BucketListLogic, BucketListMessage, WarningOf } from "@/client/usecase/remote.usecase"
import { Session, SessionMessage } from "@/client/usecase/session.usecase"
import { ActivePlace, FinderMessage } from "@/client/usecase/state.usecase"
import { ProviderReason } from "@/shared/config/error.config"
import { RemoteState, RemoteText } from "@/shared/config/remote.config"
import { SettingText } from "@/shared/config/setting.config"
import { FolderPrefix } from "@/shared/dto/key.dto"

import { Glyph, GlyphIcon } from "./icon.controller"
import { LetGo, TakenBy } from "./row.controller"
import { UpdateOffer } from "./setting.controller"

const Local = UiSchema.TaggedEnum({
  ToggledMenu: { open: Schema.Boolean },
  Hovered: { bucket: Schema.NullOr(Schema.String) }
})

const item = { EDIT: "edit", REMOVE: "remove" } as const

/** One remote and its buckets. Each loads on its own, so a slow provider does not hold up the others. */
const RemoteGroup = Html.component(BucketListLogic, {
  message: Schema.Union([Finder.receives, Local]),
  model: Schema.Struct({ menu: Schema.Boolean, over: Schema.NullOr(Schema.String) })
}).make({
  init: () => ({ menu: false, over: null }),
  update: ($, message) => {
    switch (message._tag) {
      case "Toggled":
        return $.model
      case "ToggledMenu":
        return $.evolve({ menu: message.open })
      case "Hovered":
        return $.evolve({ over: message.bucket })
      default:
        return $.evolve({ over: null }).send(Finder, message)
    }
  },
  view: (h, { menu, open, over }) => {
    const { carry, place, remote } = h.props
    const { bucket, copy } = h.queries
    const broken = remote.state === RemoteState.BROKEN
    const name = broken ? "Unreadable remote" : remote.setting.name
    const items = [
      { value: item.EDIT, label: "Edit…", disabled: broken },
      { value: item.REMOVE, label: "Remove…" }
    ]
    const warning = broken ? [remote.detail] : remote.warning.map((one) => WarningOf[one])

    const header = h.div.class("remote").children(
      h.button
        .class("remote-name")
        .attrs({ type: "button", "aria-expanded": open ? "true" : "false", title: name })
        .on("click", BucketListMessage.Toggled())
        .children(
          h.span.class("fold", open && "open").children(GlyphIcon(h, Glyph.CHEVRON)),
          h.span.class("cut").children(name)
        ),
      warning.length > 0 &&
        h.span
          .class("remote-warning")
          .attrs({ role: "img", "aria-label": warning.join(" "), title: warning.join("\n") })
          .children(GlyphIcon(h, Glyph.WARNING)),
      Menu(h, {
        props: { open: menu, items, align: "end" },
        onEmit: {
          RequestedOpen: () => Local.ToggledMenu({ open: true }),
          RequestedClose: () => Local.ToggledMenu({ open: false }),
          Picked: ({ value }) =>
            value === item.EDIT ? FinderMessage.AskedRemote({ remote }) : FinderMessage.AskedRemove({ remote }),
          Highlighted: () => undefined,
          RequestedQuery: () => undefined,
          Settled: () => undefined
        },
        view: (part) =>
          h.span.children(
            part
              .trigger({ element: h.button.class("quiet", "more").attrs({ "aria-label": `Options for ${name}` }) })
              .children("•••"),
            part
              .positioner(h.div.class("menu-place"))
              .children(
                part
                  .popup(h.div.class("menu"))
                  .children(
                    items.map(({ label, value }) =>
                      part.item({ element: h.div.class("menu-item").key(value), value }).children(label)
                    )
                  )
              )
          )
      })
    )

    if (!open) return h.li.children(header)
    if (broken) return h.li.children(header, h.p.class("side-note").children(remote.detail))
    const seen = AsyncResult.isSuccess(copy) ? copy.value?.bucket : undefined
    // Without an answer from the provider, what it said the last time is better than nothing.
    const list = AsyncResult.isSuccess(bucket) ? bucket.value.bucket : seen
    const failure = AsyncResult.isFailure(bucket) ? AsyncResult.error(bucket) : undefined
    // Common with a key for certain buckets, and the user can do something about it.
    const denied =
      failure?._tag === "Some" &&
      failure.value._tag === "ProviderError" &&
      failure.value.reason === ProviderReason.ACCESS_DENIED
    return h.li.children(
      header,
      failure?._tag === "Some" &&
        h.p
          .class("side-note")
          .attrs({ role: "alert" })
          .children(denied ? RemoteText.LIST_DENIED : FailureText(failure.value)),
      denied &&
        h.button
          .class("link", "side-act")
          .attrs({ type: "button" })
          .on("click", FinderMessage.AskedRemote({ remote }))
          .children(RemoteText.NAME_BUCKET),
      !list && !failure && h.p.class("side-note").children("Loading buckets…"),
      list?.length === 0 && h.p.class("side-note").children("No buckets"),
      list &&
        list.length > 0 &&
        h.ul.class("bucket-list").children(
          list.map(({ name: bucketName }) => {
            const location = { remoteId: remote.id, bucket: bucketName, prefix: FolderPrefix.make("") }
            const here = place?.remoteId === remote.id && place.bucket === bucketName
            return h.li.key(bucketName).children(
              h.button
                .class("bucket", here && "here", over === bucketName && "over")
                .attrs({ type: "button", title: bucketName, "aria-current": here ? "page" : "false" })
                .on("click", FinderMessage.ChosePlace({ location }))
                .on("dragenter", Local.Hovered({ bucket: bucketName }))
                .on("dragleave", Local.Hovered({ bucket: null }))
                .dropTarget({ accepts: TakenBy(carry, location) })
                .on("drop", ({ data }) => LetGo(location, data))
                .children(GlyphIcon(h, Glyph.BUCKET), h.span.class("cut").children(bucketName))
            )
          })
        )
    )
  }
})

export const Sidebar = Html.component({
  name: "Sidebar",
  model: Schema.Null,
  message: Schema.Union([Finder.receives, SessionMessage.cases.RequestedLogout]),
  reads: { finder: Finder, session: Session }
}).make({
  init: () => null,
  update: ($, message) => (message._tag === "RequestedLogout" ? $.send(Session, message) : $.send(Finder, message)),
  view: (h) => {
    const { finder, session } = h.reads
    const { remote, remoteProblem } = finder
    const place = ActivePlace(finder) ?? null
    return h.nav
      .class("sidebar")
      .attrs({ "aria-label": "Remotes" })
      .children(
        h.div.class("side-head").children(
          h.h2("Remotes"),
          h.button
            .class("quiet")
            .attrs({ type: "button", "aria-label": "Add remote", title: "Add remote" })
            .on("click", FinderMessage.AskedRemote({ remote: null }))
            .children(GlyphIcon(h, Glyph.PLUS))
        ),
        remoteProblem !== null && h.p.class("side-note").attrs({ role: "alert" }).children(remoteProblem),
        remote === null && remoteProblem === null && h.p.class("side-note").children("Loading…"),
        h.ul.class("remote-list").children(
          (remote ?? []).map((one) =>
            RemoteGroup(h, {
              key: one.id,
              props: { remote: one, edition: finder.edition[one.id] ?? 0, place, carry: finder.carry }
            })
          )
        ),
        h.div.class("side-foot").children(
          UpdateOffer(h, { key: "offer" }),
          h.button
            .class("bucket")
            .attrs({ type: "button", title: `${SettingText.TITLE} (${HintOf(Action.SETTING)})` })
            .on("click", FinderMessage.Acted({ action: Action.SETTING }))
            .children(GlyphIcon(h, Glyph.SETTING), SettingText.TITLE),
          session.passwordRequired &&
            h.button
              .class("bucket")
              .attrs({ type: "button" })
              .disabled(session.busy)
              .on("click", SessionMessage.RequestedLogout())
              .children(GlyphIcon(h, Glyph.LOGOUT), "Sign Out")
        )
      )
  }
})
