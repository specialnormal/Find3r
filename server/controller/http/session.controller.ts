import { ByteSize, Effect, Layer, Option, Redacted } from "effect"
import { HttpIncomingMessage, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"

import { SessionUsecase } from "@/server/usecase/session.usecase"
import { HttpRoute, SessionLimit } from "@/shared/config/transfer.config"
import { LoginRequest, SessionState } from "@/shared/dto/session.dto"

import { CookieOf, HttpSetting, MakeGuard, Refuse, RefusedReason, ToFailure } from "./guard.controller"

/** Four bytes for each of the 1,024 password characters, JSON escapes included with room to spare. */
const loginSize = ByteSize.kibibytes(16)
const fresh = { headers: { "cache-control": "no-store" } } as const

/** Login, logout and the session state, plus the health check of the container. */
export const SessionControllerLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const router = yield* HttpRouter.HttpRouter
    const session = yield* SessionUsecase
    const guard = yield* MakeGuard
    const { origin } = yield* HttpSetting
    const cookie = {
      httpOnly: true,
      sameSite: "strict",
      path: "/",
      secure: Option.exists(origin, (text) => text.startsWith("https:"))
    } as const

    yield* router.add("GET", HttpRoute.HEALTH, HttpServerResponse.text("ok", fresh))
    yield* router.add(
      "GET",
      HttpRoute.SESSION,
      Effect.gen(function* () {
        const state = yield* session.state(CookieOf(yield* HttpServerRequest.HttpServerRequest))
        return yield* Effect.orDie(HttpServerResponse.schemaJson(SessionState)(state, fresh))
      })
    )
    yield* router.add(
      "POST",
      HttpRoute.LOGIN,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        yield* guard.mutation(request)
        const body = yield* HttpServerRequest.schemaBodyJson(LoginRequest).pipe(
          Effect.provideService(HttpIncomingMessage.MaxBodySize, loginSize),
          Effect.mapError(() => Refuse(RefusedReason.INVALID))
        )
        // Forwarding headers can be forged, so only the connected peer counts.
        const { expiresEpoch, token } = yield* session.login(
          body,
          Option.getOrElse(request.remoteAddress, () => "")
        )
        return yield* HttpServerResponse.empty(fresh).pipe(
          HttpServerResponse.setCookie(SessionLimit.COOKIE, Redacted.value(token), {
            ...cookie,
            expires: new Date(expiresEpoch)
          }),
          Effect.orDie
        )
      }).pipe(Effect.catch(ToFailure))
    )
    yield* router.add(
      "POST",
      HttpRoute.LOGOUT,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        yield* guard.mutation(request)
        yield* session.logout(CookieOf(request))
        return yield* HttpServerResponse.empty(fresh).pipe(
          HttpServerResponse.expireCookie(SessionLimit.COOKIE, cookie),
          Effect.orDie
        )
      }).pipe(Effect.catch(ToFailure))
    )
  })
)
