import { Effect, Layer } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import { RpcServer } from "effect/rpc"

import { SessionUsecase } from "@/server/usecase/session.usecase"
import { HttpRoute } from "@/shared/config/transfer.config"

import { CookieOf, MakeGuard, ToFailure } from "./guard.controller"

/**
 * RPC over WebSocket. CORS does not cover WebSockets, so the Origin check here is what keeps other sites out.
 * The socket closes when its session ends; that interrupts its streams, while jobs go on in their own scope.
 */
export const SocketControllerLayer = Layer.effect(
  RpcServer.Protocol,
  Effect.gen(function* () {
    const router = yield* HttpRouter.HttpRouter
    const session = yield* SessionUsecase
    const guard = yield* MakeGuard
    const { httpEffect, protocol } = yield* RpcServer.makeProtocolWithHttpEffectWebsocket
    yield* router.add(
      "GET",
      HttpRoute.RPC,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        yield* guard.sameOrigin(request)
        yield* guard.signedIn(request)
        return yield* Effect.raceFirst(
          httpEffect,
          Effect.as(session.ended(CookieOf(request)), HttpServerResponse.empty())
        )
      }).pipe(Effect.catch(ToFailure))
    )
    return protocol
  })
)
