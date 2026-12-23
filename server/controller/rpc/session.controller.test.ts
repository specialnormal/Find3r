import { expect, it } from "@effect/vitest"
import { Effect, Layer, Redacted, Stream } from "effect"
import { Headers } from "effect/http"
import { Rpc, RpcGroup, RpcTest } from "effect/rpc"

import { SessionUsecase } from "@/server/usecase/session.usecase"
import { SessionLimit } from "@/shared/config/transfer.config"
import { SessionExpired } from "@/shared/dto/error.dto"
import { SessionGuard } from "@/shared/dto/finder.dto"
import { Count } from "@/shared/dto/number.dto"

import { SessionGuardLayer } from "./session.controller"

const Probe = RpcGroup.make(
  Rpc.make("Ping", { success: Count }),
  Rpc.make("Tick", { success: Count, stream: true })
).middleware(SessionGuard)

const open = new Set(["good"])
const reached: string[] = []
const handler = Probe.toLayer({
  Ping: () => Effect.sync(() => reached.push("ping")),
  Tick: () => Stream.sync(() => reached.push("tick"))
})
const session = Layer.mock(SessionUsecase, {
  check: (cookie) =>
    cookie !== undefined && open.has(Redacted.value(cookie)) ? Effect.void : Effect.fail(new SessionExpired())
})
const layer = Layer.merge(handler, SessionGuardLayer.pipe(Layer.provide(session)))
const cookie = (value: string) => ({ headers: Headers.fromInput({ cookie: `a=b; ${SessionLimit.COOKIE}=${value}` }) })

it.effect("checks the session before every call, not only the first", () =>
  Effect.gen(function* () {
    const client = yield* RpcTest.makeClient(Probe)
    expect(yield* client.Ping(undefined, cookie("good"))).toBe(1)
    open.delete("good")
    expect(yield* Effect.flip(client.Ping(undefined, cookie("good")))).toBeInstanceOf(SessionExpired)
    expect(yield* Effect.flip(client.Ping())).toBeInstanceOf(SessionExpired)
    expect(yield* Effect.flip(Stream.runDrain(client.Tick(undefined, cookie("bad"))))).toBeInstanceOf(SessionExpired)
    expect(reached).toEqual(["ping"])
  }).pipe(Effect.scoped, Effect.provide(layer))
)
