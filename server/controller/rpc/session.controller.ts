import { Effect, Layer, Redacted, UndefinedOr } from "effect"
import { Cookies } from "effect/http"

import { SessionUsecase } from "@/server/usecase/session.usecase"
import { SessionLimit } from "@/shared/config/transfer.config"
import { SessionGuard } from "@/shared/dto/finder.dto"

/** Checks the session before every call. The server adds the upgrade request's headers to each message. */
export const SessionGuardLayer = Layer.effect(
  SessionGuard,
  Effect.map(SessionUsecase, (session) =>
    SessionGuard.of((effect, { headers }) => {
      const cookie = Cookies.parseHeader(headers["cookie"] ?? "")[SessionLimit.COOKIE]
      return Effect.andThen(session.check(UndefinedOr.map(cookie, (text) => Redacted.make(text))), effect)
    })
  )
)
