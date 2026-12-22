import { Schema } from "effect"
import type { View } from "effect/ui"
import { Html } from "effect/ui/html"

import { Session, SessionPhase } from "@/client/usecase/session.usecase"

import { LoginPage } from "./login.controller"

/**
 * Shows the login page or the window. The window brings its own socket and exists only while the session is open,
 * because the server reads the session when the socket opens.
 */
export const MakeApp = <R>(window: (h: Html.H<never>) => View.Content<never, R>) =>
  Html.component({
    name: "App",
    model: Schema.Null,
    message: Schema.Never,
    reads: { session: Session }
  }).make({
    init: () => null,
    update: ($) => $.model,
    view: (h) =>
      h.div
        .class("app")
        .children(h.reads.session.phase === SessionPhase.OPEN ? window(h) : LoginPage(h, { key: "login" }))
  })
