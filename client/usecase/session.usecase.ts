import { Effect, Schema } from "effect"
import { Command, Component, UiSchema } from "effect/ui"

import { SessionRepository } from "@/client/repository/session.repository"
import { SessionState } from "@/shared/dto/session.dto"

export const SessionPhase = {
  CHECKING: "checking",
  OPEN: "open",
  /** A password is needed. */
  LOCKED: "locked",
  /** The server did not answer the first question. */
  UNREACHABLE: "unreachable"
} as const

const Password = Schema.Redacted(Schema.String)

export const SessionMessage = UiSchema.TaggedEnum({
  Checked: { state: SessionState },
  FailedCheck: {},
  RequestedCheck: {},
  Submitted: { password: Password },
  LoggedIn: {},
  FailedLogin: { text: Schema.String },
  RequestedLogout: {},
  /** Some call was refused because the session is over. */
  Expired: {}
})

export class CheckSession extends Command.Service<CheckSession>()("find3r/CheckSession", {
  success: SessionMessage,
  mode: "switch"
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      SessionRepository,
      ({ state }) =>
        () =>
          Effect.match(state, {
            onSuccess: (found) => SessionMessage.Checked({ state: found }),
            onFailure: () => SessionMessage.FailedCheck()
          })
    )
  )
}

const waitText = (millis: number) => {
  const second = Math.ceil(millis / 1_000)
  return `Too many attempts. Try again in ${second === 1 ? "1 second" : `${second} seconds`}.`
}

export class Login extends Command.Service<Login>()("find3r/Login", {
  args: { password: Password },
  success: SessionMessage,
  mode: "switch"
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      SessionRepository,
      ({ login }) =>
        (request) =>
          Effect.match(login(request), {
            onSuccess: () => SessionMessage.LoggedIn(),
            onFailure: (failure) => {
              switch (failure._tag) {
                case "LoginRefused":
                  return SessionMessage.FailedLogin({ text: "The password is wrong." })
                case "LoginLimited":
                  return SessionMessage.FailedLogin({ text: waitText(failure.retryAfterMillis) })
                case "ContentError":
                  return SessionMessage.FailedLogin({ text: failure.detail })
              }
            }
          })
    )
  )
}

export class Logout extends Command.Service<Logout>()("find3r/Logout", { success: SessionMessage }) {
  static readonly layer = this.toLayer(
    Effect.map(
      SessionRepository,
      ({ logout, state }) =>
        () =>
          // Asking afterwards tells the truth even when the logout request itself was lost.
          Effect.andThen(Effect.ignore(logout), state).pipe(
            Effect.match({
              onSuccess: (found) => SessionMessage.Checked({ state: found }),
              onFailure: () => SessionMessage.FailedCheck()
            })
          )
    )
  )
}

/** Who may see the window. It lives above everything that needs the RPC socket. */
export const Session = Component.define({
  name: "Session",
  model: Schema.Struct({
    phase: Schema.Enum(SessionPhase),
    /** Without a password there is nothing to log out of. */
    passwordRequired: Schema.Boolean,
    busy: Schema.Boolean,
    problem: Schema.NullOr(Schema.String)
  }),
  message: SessionMessage,
  shares: { value: ({ model }) => model, receives: ["RequestedCheck", "Submitted", "RequestedLogout", "Expired"] },
  restore: false
}).make({
  init: ($) =>
    $.set({ phase: SessionPhase.CHECKING, passwordRequired: false, busy: false, problem: null }).run(
      CheckSession.make()
    ),
  update: {
    Checked: ($, { state: { authenticated, passwordRequired } }) =>
      $.evolve({
        phase: authenticated || !passwordRequired ? SessionPhase.OPEN : SessionPhase.LOCKED,
        passwordRequired,
        busy: false
      }),
    // A window that is already open shows its own "Reconnecting" notice.
    FailedCheck: ($) =>
      $.evolve({ busy: false, phase: (phase) => (phase === SessionPhase.CHECKING ? SessionPhase.UNREACHABLE : phase) }),
    RequestedCheck: ($) =>
      $.evolve({
        phase: (phase) => (phase === SessionPhase.UNREACHABLE ? SessionPhase.CHECKING : phase)
      }).run(CheckSession.make()),
    Submitted: ($, { password }) =>
      $.model.busy ? $.model : $.evolve({ busy: true, problem: null }).run(Login.make({ password })),
    LoggedIn: ($) => $.evolve({ busy: false, problem: null, phase: SessionPhase.OPEN }),
    FailedLogin: ($, { text }) => $.evolve({ busy: false, problem: text }),
    RequestedLogout: ($) => $.evolve({ busy: true, problem: null }).run(Logout.make()),
    Expired: ($) =>
      $.evolve({
        phase: SessionPhase.LOCKED,
        passwordRequired: true,
        busy: false,
        problem: "Your session has ended. Sign in to continue where you left off."
      })
  }
})
