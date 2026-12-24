import { Redacted, Schema } from "effect"
import type { View } from "effect/ui"
import { Html } from "effect/ui/html"

import { Finder } from "@/client/usecase/finder.usecase"
import {
  CheckForm,
  HasOwn,
  IsPlain,
  NeedSecret,
  RemoteFormLogic,
  RemoteFormMessage,
  SecretField,
  TextField,
  WarningOf
} from "@/client/usecase/remote.usecase"
import { FinderMessage } from "@/client/usecase/state.usecase"
import { Addressing, Ask, Provider, ProviderPreset, RemoteText, RemoteWarning } from "@/shared/config/remote.config"

import { Glyph, GlyphIcon } from "./icon.controller"

const text = {
  [TextField.NAME]: { label: "Name", hint: "" },
  [TextField.ENDPOINT]: { label: "Endpoint", hint: "" },
  [TextField.REGION]: { label: "Region", hint: "" },
  [TextField.BUCKET]: { label: "Buckets", hint: RemoteText.BUCKET_HINT }
} as const
const secret = {
  [SecretField.ACCESS_KEY]: "Access key ID",
  [SecretField.SECRET_KEY]: "Secret access key",
  [SecretField.SESSION_TOKEN]: "Session token"
} as const
const addressing = { [Addressing.PATH]: "Path", [Addressing.VIRTUAL_HOST]: "Virtual host" } as const

const Closed = Schema.Struct({ _tag: Schema.tag("Closed") })
type Closed = typeof Closed.Type

/** Add or edit a remote. A stored key is never shown again: its fields start empty and say so. */
export const RemoteSheet = Html.component(RemoteFormLogic, { message: Closed }).make({
  update: ($, message) => (message._tag === "Closed" ? $.send(Finder, FinderMessage.ClosedSheet()) : $.model),
  view: (h, model) => {
    const { advanced, anyway, busy, form, problem, tried } = model
    const { remote } = h.props
    const wrong = tried ? CheckForm(form, remote) : {}
    const keep = !NeedSecret(form, remote)
    const preset = ProviderPreset[form.provider]
    const isAsked = (one: Ask) => preset.ask.some((each) => each === one)
    const hidden = [TextField.ENDPOINT, TextField.REGION].filter((one) => !isAsked(one))
    const open = advanced || HasOwn(form) || hidden.some((one) => wrong[one] !== undefined)

    const placeholder = {
      [TextField.NAME]: preset.label,
      [TextField.ENDPOINT]: preset.sample,
      [TextField.REGION]: preset.region,
      [TextField.BUCKET]: ""
    }

    const row = (
      id: string,
      label: string,
      control: View.Content<typeof RemoteFormMessage.Type | Closed>,
      note?: string,
      fault?: string
    ) =>
      h.div
        .class("form-row")
        .children(
          h.label.attrs({ for: id }).children(label),
          h.div
            .class("form-control")
            .children(
              control,
              fault !== undefined && h.p.id(`${id}-problem`).class("problem").children(fault),
              fault === undefined &&
                note !== undefined &&
                note !== "" &&
                h.p.id(`${id}-note`).class("form-note").children(note)
            )
        )
    const describe = (id: string, note: string, fault: string | undefined) => ({
      "aria-invalid": fault === undefined ? ("false" as const) : ("true" as const),
      ...(fault === undefined && note === ""
        ? {}
        : { "aria-describedby": fault === undefined ? `${id}-note` : `${id}-problem` })
    })
    const textRow = (field: (typeof TextField)[keyof typeof TextField]) => {
      const { label } = text[field]
      const hint = field === TextField.ENDPOINT ? preset.hint : text[field].hint
      const note = field === TextField.ENDPOINT && IsPlain(form) ? WarningOf[RemoteWarning.PLAIN_HTTP] : hint
      return row(
        field,
        label,
        h.input
          .id(field)
          .class("input")
          .attrs({
            type: "text",
            autocomplete: "off",
            spellcheck: "false",
            ...(busy ? { readonly: "" } : {}),
            placeholder: placeholder[field],
            ...describe(field, note, wrong[field])
          })
          .value(form[field])
          .on("input", ({ value }) => RemoteFormMessage.ChangedText({ field, value })),
        note,
        wrong[field]
      )
    }
    const secretRow = (field: (typeof SecretField)[keyof typeof SecretField]) => {
      const optional = field === SecretField.SESSION_TOKEN
      return row(
        field,
        secret[field],
        h.input
          .id(field)
          .class("input")
          .attrs({
            type: field === SecretField.ACCESS_KEY ? "text" : "password",
            autocomplete: "off",
            spellcheck: "false",
            ...(busy ? { readonly: "" } : {}),
            placeholder: optional ? "Optional" : keep ? RemoteText.KEEP : "",
            ...describe(field, "", wrong[field])
          })
          .value(Redacted.value(form[field]))
          .on("input", ({ value }) => RemoteFormMessage.ChangedSecret({ field, value: Redacted.make(value) })),
        undefined,
        wrong[field]
      )
    }

    return h.form
      .class("remote-form")
      .on("submit", RemoteFormMessage.RequestedSave(), { preventDefault: true })
      .children(
        h.div.class("form-body").children(
          row(
            "provider",
            "Provider",
            h.select
              .id("provider")
              .class("input", "select")
              .value(form.provider)
              .disabled(busy)
              .on("change", ({ value }) => {
                const provider = Object.values(Provider).find((one) => one === value)
                return provider && RemoteFormMessage.ChoseProvider({ provider })
              })
              .children(
                Object.values(Provider).map((one) =>
                  h.option.key(one).attrs({ value: one }).children(ProviderPreset[one].label)
                )
              ),
            preset.help
          ),
          textRow(TextField.NAME),
          isAsked(Ask.ENDPOINT) && textRow(TextField.ENDPOINT),
          isAsked(Ask.REGION) && textRow(TextField.REGION),
          secretRow(SecretField.ACCESS_KEY),
          secretRow(SecretField.SECRET_KEY),
          textRow(TextField.BUCKET),
          h.button
            .class("fold-line")
            .attrs({ type: "button", "aria-expanded": open ? "true" : "false" })
            .on("click", RemoteFormMessage.ToggledAdvanced())
            .children(h.span.class("fold", open && "open").children(GlyphIcon(h, Glyph.CHEVRON)), RemoteText.ADVANCED),
          open && hidden.map((field) => textRow(field)),
          open &&
            row(
              "addressing",
              "Addressing",
              h.select
                .id("addressing")
                .class("input", "select")
                .value(form.addressing)
                .disabled(busy)
                .on("change", ({ value }) => {
                  const found = Object.values(Addressing).find((one) => one === value)
                  return found && RemoteFormMessage.ChoseAddressing({ addressing: found })
                })
                .children(
                  Object.values(Addressing).map((one) =>
                    h.option.key(one).attrs({ value: one }).children(addressing[one])
                  )
                )
            ),
          open && secretRow(SecretField.SESSION_TOKEN)
        ),
        h.p
          .class("form-result", problem !== null && "problem")
          .attrs({ role: "status" })
          .children(problem ?? ""),
        h.div.class("sheet-foot").children(
          anyway &&
            h.button
              .class("button")
              .attrs({ type: "button" })
              .on("click", RemoteFormMessage.RequestedAnyway())
              .children(RemoteText.ANYWAY),
          h.span.class("grow"),
          h.button.class("button").attrs({ type: "button" }).on("click", { _tag: "Closed" }).children("Cancel"),
          h.button
            .class("button", "primary")
            .attrs({ type: "submit" })
            .disabled(busy)
            .children(busy ? RemoteText.CONNECTING : remote ? RemoteText.SAVE : RemoteText.CONNECT)
        )
      )
  }
})
