import { Redacted, Schema } from "effect"
import { Html } from "effect/ui/html"

import { ProductName } from "@/client/config/transfer.config"
import { Session, SessionMessage, SessionPhase } from "@/client/usecase/session.usecase"

import { Glyph, GlyphIcon } from "./icon.controller"

const Message = Schema.Union([SessionMessage.cases.Submitted, SessionMessage.cases.RequestedCheck])

/** What stands in place of the window until the session is open. */
export const LoginPage = Html.component({
  name: "LoginPage",
  model: Schema.Null,
  message: Message,
  reads: { session: Session }
}).make({
  init: () => null,
  update: ($, message) => $.send(Session, message),
  view: (h) => {
    const { busy, phase, problem } = h.reads.session
    if (phase === SessionPhase.CHECKING)
      return h.main.class("gate").attrs({ "aria-busy": "true", "aria-label": ProductName })
    if (phase === SessionPhase.UNREACHABLE) {
      return h.main
        .class("gate")
        .children(
          h.div
            .class("gate-card")
            .children(
              h.span.class("gate-mark").children(GlyphIcon(h, Glyph.SERVER)),
              h.h1(`${ProductName} cannot be reached`),
              h.p.attrs({ role: "alert" }).children("The server did not answer. Check that it is running."),
              h.button.class("button", "primary").on("click", SessionMessage.RequestedCheck()).children("Try Again")
            )
        )
    }
    return h.main.class("gate").children(
      h.form
        .class("gate-card")
        .on("submit", ({ fields }) => SessionMessage.Submitted({ password: Redacted.make(fields["password"] ?? "") }), {
          preventDefault: true
        })
        .children(
          h.span.class("gate-mark").children(GlyphIcon(h, Glyph.BUCKET)),
          h.h1(ProductName),
          h.label.class("gate-label").attrs({ for: "password" }).children("Password"),
          h.input
            .id("password")
            .class("input")
            .attrs({
              name: "password",
              type: "password",
              autocomplete: "current-password",
              autofocus: "",
              required: "",
              "aria-invalid": problem === null ? "false" : "true",
              "aria-describedby": "login-problem"
            }),
          h.p
            .id("login-problem")
            .class("problem")
            .attrs({ role: "alert" })
            .children(problem ?? ""),
          h.button
            .class("button", "primary")
            .attrs({ type: "submit" })
            .disabled(busy)
            .children(busy ? "Signing In…" : "Sign In")
        )
    )
  }
})
