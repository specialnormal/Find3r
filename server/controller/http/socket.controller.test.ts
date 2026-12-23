import { expect, it } from "@effect/vitest"
import { Cause, Deferred, Effect, Layer, Option, Queue } from "effect"
import { HttpRouter, HttpServerRequest, type HttpServerResponse } from "effect/http"
import { Rpc, RpcGroup, RpcSerialization, RpcServer } from "effect/rpc"
import { Socket } from "effect/socket"

import { SessionUsecase } from "@/server/usecase/session.usecase"
import { HttpRoute, SessionLimit } from "@/shared/config/transfer.config"
import { SessionExpired } from "@/shared/dto/error.dto"
import { Count } from "@/shared/dto/number.dto"

import { HttpSetting } from "./guard.controller"
import { SocketControllerLayer } from "./socket.controller"

const host = "nas.test:8080"
const cookie = `${SessionLimit.COOKIE}=good`
const Probe = RpcGroup.make(Rpc.make("Ping", { success: Count }))
const closed = new Socket.SocketError({ reason: new Socket.SocketCloseError({ code: 1006 }) })

/** A socket driven by hand. `gone` completes once the server lets go of it. */
const makeSocket = Effect.gen(function* () {
  const inbox = yield* Queue.make<string, Socket.SocketError>()
  const outbox = yield* Queue.unbounded<string>()
  const gone = yield* Deferred.make<void>()
  const write = (chunk: string | Uint8Array | Socket.CloseEvent) =>
    typeof chunk === "string" ? Effect.asVoid(Queue.offer(outbox, chunk)) : Effect.void
  const socket = Socket.make({
    writer: Effect.succeed({ write, writeAll: (chunk) => Effect.forEach(chunk, write, { discard: true }) }),
    reader: Effect.acquireRelease(
      Effect.succeed({
        pull: Effect.map(Queue.take(inbox), (text) => [text] as const),
        upgrade: Socket.SocketUpgradeError.unsupported
      }),
      () => Effect.andThen(Queue.failCause(inbox, Cause.fail(closed)), Deferred.succeed(gone, undefined))
    )
  })
  return { inbox, outbox, gone, socket }
})

const serve = Effect.gen(function* () {
  const signedOut = yield* Deferred.make<void>()
  const { gone, inbox, outbox, socket } = yield* makeSocket
  const session = Layer.mock(SessionUsecase, {
    check: (cookie) => (cookie === undefined ? Effect.fail(new SessionExpired()) : Effect.void),
    ended: () => Deferred.await(signedOut)
  })
  const route = RpcServer.layer(Probe).pipe(
    Layer.provide(Probe.toLayer({ Ping: () => Effect.succeed(7) })),
    Layer.provide(SocketControllerLayer),
    Layer.provide([RpcSerialization.layerNdjson, session, Layer.succeed(HttpSetting, { origin: Option.none() })]),
    Layer.provideMerge(HttpRouter.layer)
  )
  const context = yield* Layer.build(route)
  const app = Effect.flatMap(HttpRouter.HttpRouter, (router) => router.asHttpEffect()).pipe(
    Effect.provideContext(context)
  )
  const upgrade = (headers: Record<string, string>): Effect.Effect<HttpServerResponse.HttpServerResponse, unknown> => {
    const request = HttpServerRequest.fromWeb(
      new Request(`http://${host}${HttpRoute.RPC}`, { headers: { host, ...headers } })
    )
    const upgradable = new Proxy(request, {
      get: (target, key) => (key === "upgrade" ? Effect.succeed(socket) : Reflect.get(target, key))
    })
    return app.pipe(Effect.provideService(HttpServerRequest.HttpServerRequest, upgradable), Effect.scoped)
  }
  return { gone, inbox, outbox, signedOut, upgrade }
})

it.effect("upgrades only a signed-in page of this origin", () =>
  Effect.gen(function* () {
    const { upgrade } = yield* serve
    expect((yield* upgrade({ cookie })).status).toBe(403)
    expect((yield* upgrade({ cookie, origin: "http://evil.test" })).status).toBe(403)
    expect((yield* upgrade({ origin: `http://${host}` })).status).toBe(401)
  }).pipe(Effect.scoped)
)

it.effect("answers calls and closes the socket at logout", () =>
  Effect.gen(function* () {
    const { gone, inbox, outbox, signedOut, upgrade } = yield* serve
    yield* Effect.forkScoped(upgrade({ cookie, origin: `http://${host}` }))
    yield* Queue.offer(inbox, '{"_tag":"Request","id":"1","tag":"Ping","payload":null,"headers":[]}\n')
    expect(JSON.parse(yield* Queue.take(outbox))).toEqual({
      _tag: "Exit",
      requestId: "1",
      exit: { _tag: "Success", value: 7 }
    })
    expect(yield* Deferred.isDone(gone)).toBe(false)
    yield* Deferred.succeed(signedOut, undefined)
    yield* Deferred.await(gone)
  }).pipe(Effect.scoped)
)
