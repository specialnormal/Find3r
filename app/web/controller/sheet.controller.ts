import { Effect, Schema } from "effect"
import { Component, Mount, UiSchema, type View } from "effect/ui"
import { Html } from "effect/ui/html"
import { Dialog } from "effect/ui/kit"

import { NewFolderName } from "@/client/config/finder.config"
import { Finder } from "@/client/usecase/finder.usecase"
import { CountText, ItemText, SizeText } from "@/client/usecase/format.usecase"
import { ConfirmationOf, PolicyText, TargetOf } from "@/client/usecase/job.usecase"
import { FinderMessage, type Sheet } from "@/client/usecase/state.usecase"
import { SettingText } from "@/shared/config/setting.config"
import { SupportText, SupportUrl } from "@/shared/config/support.config"
import { ConflictPolicy } from "@/shared/config/transfer.config"

import { Glyph, GlyphIcon } from "./icon.controller"
import { RemoteSheet } from "./remote.controller"
import { SettingBody } from "./setting.controller"

const Drafted = UiSchema.TaggedEnum({ Drafted: { name: Schema.String } })
const Message = Schema.Union([Finder.receives, Drafted])
type H = Html.H<typeof Message.Type>

const SelectText = Mount.make("SelectText", {}, (field: HTMLInputElement) =>
  Effect.sync(() => {
    field.select()
    return Component.noop
  })
)

const title: Record<Sheet["_tag"], string> = {
  Counting: "Preparing…",
  Confirm: "Confirm",
  Folder: "New Folder",
  Remote: "Remote",
  Remove: "Remove Remote",
  Setting: SettingText.TITLE
}

const button = (h: H, label: string, message: typeof Finder.receives.Type, look?: "primary" | "danger") =>
  h.button.key(label).class("button", look).attrs({ type: "button" }).on("click", message).children(label)

const cancel = (h: H) => button(h, "Cancel", FinderMessage.ClosedSheet())

/** Every dialog that asks before something changes. Only one is ever open. */
export const SheetHost = Html.component({
  name: "SheetHost",
  model: Schema.Struct({ draft: Schema.String }),
  message: Message,
  reads: { finder: Finder }
}).make({
  init: () => ({ draft: NewFolderName }),
  update: ($, message) => {
    if (message._tag === "Drafted") return $.evolve({ draft: message.name })
    const next = message._tag === "ClosedSheet" ? $.evolve({ draft: NewFolderName }) : $.set($.model)
    return next.send(Finder, message)
  },
  view: (h, { draft }) => {
    const { sheet } = h.reads.finder
    return Dialog(h, {
      props: { open: sheet !== null, modal: true, disablePointerDismissal: true },
      onEmit: {
        RequestedOpen: () => undefined,
        RequestedClose: () => FinderMessage.ClosedSheet(),
        Settled: () => undefined
      },
      view: (part) => {
        const alert = (mark: "danger" | "plain", content: View.Children<typeof Message.Type, never>) =>
          h.div
            .class("alert")
            .children(
              h.span
                .class("alert-mark", mark)
                .children(GlyphIcon(h, mark === "danger" ? Glyph.WARNING : Glyph.FOLDER_ADD)),
              h.div.class("alert-text").children(content)
            )

        const body = (open: Sheet) => {
          switch (open._tag) {
            case "Counting":
              return [
                part.title(h.h2.class("alert-title")).children(title.Counting),
                h.p
                  .attrs({ role: "status" })
                  .children(
                    open.count === 0
                      ? "Finding everything this includes."
                      : `${ItemText(open.count)} so far${open.size > 0 ? `, ${SizeText(open.size)}` : ""}.`
                  ),
                h.div.class("bar", "endless").children(h.span),
                h.div.class("sheet-foot").children(h.span.class("grow"), cancel(h))
              ]
            case "Confirm": {
              const said = ConfirmationOf(open.plan, TargetOf(open.request))
              const asks = open.plan.conflictCount > 0
              return [
                alert(said.destructive ? "danger" : "plain", [
                  part.title(h.h2.class("alert-title")).children(said.title),
                  said.name.length > 0 &&
                    h.ul.class("alert-name").children(said.name.map((name, at) => h.li.key(String(at)).children(name))),
                  part.description(h.p).children(said.body),
                  ...said.notice.map((one) => h.p.key(one).class("alert-note").children(one)),
                  asks &&
                    h.p.children(
                      open.plan.conflictCount === 1
                        ? "This name is already taken there:"
                        : `${CountText(open.plan.conflictCount)} names are already taken there:`
                    ),
                  asks &&
                    h.ul
                      .class("conflict")
                      .attrs({ tabindex: "0", "aria-label": "Names already taken" })
                      .children(
                        said.conflict.map((name, at) => h.li.key(String(at)).children(name)),
                        said.conflictMore > 0 && h.li.children(`and ${CountText(said.conflictMore)} more`)
                      )
                ]),
                h.div
                  .class("sheet-foot", asks && "many")
                  .children(
                    asks && cancel(h),
                    h.span.class("grow"),
                    !asks && cancel(h),
                    asks
                      ? [ConflictPolicy.SKIP, ConflictPolicy.REPLACE, ConflictPolicy.ASK, ConflictPolicy.KEEP_BOTH].map(
                          (conflict) =>
                            conflict === ConflictPolicy.KEEP_BOTH
                              ? part.initialFocus(
                                  button(h, PolicyText[conflict], FinderMessage.ConfirmedJob({ conflict }), "primary")
                                )
                              : button(h, PolicyText[conflict], FinderMessage.ConfirmedJob({ conflict }))
                        )
                      : button(
                          h,
                          said.button,
                          FinderMessage.ConfirmedJob({ conflict: ConflictPolicy.ASK }),
                          said.destructive ? "danger" : "primary"
                        )
                  )
              ]
            }
            case "Folder":
              return [
                h.form
                  .on("submit", () => FinderMessage.SubmittedFolder({ name: draft }), { preventDefault: true })
                  .children(
                    part.title(h.h2.class("alert-title")).children(title.Folder),
                    h.label.class("stack").children(
                      "Name",
                      h.input
                        .class("input")
                        .attrs({
                          type: "text",
                          autocomplete: "off",
                          spellcheck: "false",
                          "aria-invalid": open.problem === null ? "false" : "true"
                        })
                        .value(draft)
                        .on("input", ({ value }) => Drafted.Drafted({ name: value }))
                        .onMount(SelectText())
                    ),
                    h.p
                      .class("problem")
                      .attrs({ role: "alert" })
                      .children(open.problem ?? ""),
                    h.div.class("sheet-foot").children(
                      h.span.class("grow"),
                      cancel(h),
                      h.button
                        .class("button", "primary")
                        .attrs({ type: "submit" })
                        .disabled(open.busy || draft.trim() === "")
                        .children("Create")
                    )
                  )
              ]
            case "Remote":
              return [
                part.title(h.h2.class("alert-title")).children(open.remote === null ? "Add Remote" : "Edit Remote"),
                RemoteSheet(h, {
                  key: open.remote?.id ?? "new",
                  props: { remote: open.remote },
                  onEmit: {
                    Saved: ({ remote }) => FinderMessage.SavedRemote({ remote }),
                    Expired: () => FinderMessage.Expired()
                  }
                })
              ]
            case "Setting":
              return [
                part.title(h.h2.class("alert-title")).children(title.Setting),
                SettingBody(h, { key: "setting" }),
                h.div
                  .class("sheet-foot")
                  .children(
                    h.a
                      .class("link")
                      .attrs({ href: SupportUrl.HELP, target: "_blank", rel: "noopener noreferrer" })
                      .children(SupportText.HELP),
                    h.span.class("grow"),
                    button(h, SettingText.DONE, FinderMessage.ClosedSheet(), "primary")
                  )
              ]
            case "Remove":
              return [
                alert("danger", [
                  part.title(h.h2.class("alert-title")).children(`Remove “${open.name}”?`),
                  part
                    .description(h.p)
                    .children("Find3r forgets this remote and its key. Nothing in its buckets is deleted."),
                  open.problem !== null && h.p.class("problem").attrs({ role: "alert" }).children(open.problem)
                ]),
                h.div.class("sheet-foot").children(
                  h.span.class("grow"),
                  cancel(h),
                  h.button
                    .class("button", "danger")
                    .attrs({ type: "button" })
                    .disabled(open.busy)
                    .on("click", FinderMessage.ConfirmedRemove())
                    .children(open.busy ? "Removing…" : "Remove")
                )
              ]
          }
        }
        return h.div.children(
          part
            .portal(h.div.class("dialog-layer"))
            ?.children(
              part.backdrop(h.div.class("backdrop")),
              part
                .viewport(h.div.class("dialog-view"))
                .children(
                  part
                    .popup(
                      h.div.class(
                        "dialog",
                        sheet?._tag === "Remote" && "wide",
                        sheet?._tag === "Confirm" && sheet.plan.conflictCount > 0 && "broad"
                      )
                    )
                    .children(sheet ? body(sheet) : [])
                )
            )
        )
      }
    })
  }
})
