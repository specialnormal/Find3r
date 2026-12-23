import { Redacted, Schema } from "effect"
import type { View } from "effect/ui"
import { Html } from "effect/ui/html"

import { Finder } from "@/client/usecase/finder.usecase"
import {
  CheckForm,
  IsPlain,
  NeedSecret,
  RemoteFormLogic,
  RemoteFormMessage,
  SecretField,
  TextField,
  WarningOf
} from "@/client/usecase/remote.usecase"
import { FinderMessage } from "@/client/usecase/state.usecase"
import { Addressing, Provider, ProviderPreset, RemoteWarning } from "@/shared/config/remote.config"

const text = {
  [TextField.NAME]: { label: "Name", hint: "" },
  [TextField.ENDPOINT]: { label: "Endpoint", hint: "" },
  [TextField.REGION]: { label: "Region", hint: "" },
  [TextField.BUCKET]: {
    label: "Buckets",
    hint: "Optional. Name them if your key may not list buckets. Separate names with commas."
  }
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
    const { busy, check, form, problem, tried } = model
    const { remote } = h.props
    const wrong = tried ? CheckForm(form, remote) : {}
    const keep = !NeedSecret(form, remote)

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
      const { hint, label } = text[field]
      const note = field === TextField.ENDPOINT && IsPlain(form) ? WarningOf[RemoteWarning.PLAIN_HTTP] : hint
      return row(
        field,
        label,
        h.input
          .id(field)
          .class("input")
          .attrs({ type: "text", autocomplete: "off", spellcheck: "false", ...describe(field, note, wrong[field]) })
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
            placeholder: optional ? "Optional" : keep ? "Stored. Leave empty to keep it" : "",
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
              .on("change", ({ value }) => {
                const provider = Object.values(Provider).find((one) => one === value)
                return provider && RemoteFormMessage.ChoseProvider({ provider })
              })
              .children(
                Object.values(Provider).map((one) =>
                  h.option.key(one).attrs({ value: one }).children(ProviderPreset[one].label)
                )
              )
          ),
          textRow(TextField.NAME),
          textRow(TextField.ENDPOINT),
          textRow(TextField.REGION),
          row(
            "addressing",
            "Addressing",
            h.select
              .id("addressing")
              .class("input", "select")
              .value(form.addressing)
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
          h.hr,
          secretRow(SecretField.ACCESS_KEY),
          secretRow(SecretField.SECRET_KEY),
          secretRow(SecretField.SESSION_TOKEN),
          h.hr,
          textRow(TextField.BUCKET)
        ),
        h.p
          .class("form-result", problem !== null && "problem")
          .attrs({ role: "status" })
          .children(problem ?? check ?? ""),
        h.div.class("sheet-foot").children(
          h.button
            .class("button")
            .attrs({ type: "button" })
            .disabled(busy !== null)
            .on("click", RemoteFormMessage.RequestedTest())
            .children(busy === "test" ? "Testing…" : "Test Connection"),
          h.span.class("grow"),
          h.button.class("button").attrs({ type: "button" }).on("click", { _tag: "Closed" }).children("Cancel"),
          h.button
            .class("button", "primary")
            .attrs({ type: "submit" })
            .disabled(busy !== null)
            .children(busy === "save" ? "Saving…" : "Save")
        )
      )
  }
})
