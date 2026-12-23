import { expect, it } from "@effect/vitest"
import { Context, Effect, Layer, SubscriptionRef } from "effect"
import { Socket } from "effect/socket"
import { TestClock } from "effect/testing"

import { AppHost, KeySourceName } from "@/shared/config/app.config"

import { Connection, ConnectionLayer } from "./connection.adapter"
import { FinderClient, FinderClientFrom, SocketUrl } from "./finder.adapter"

const status = { version: "1", host: AppHost.WEB, keySource: KeySourceName.ENV, warning: [], timeZone: "UTC" }

/** Answers every request with the same status, in the frames the real server sends. */
const socket = Layer.effect(
  Socket.Socket,
  Socket.fromTransformStream(
    Effect.sync(() => {
      const decoder = new TextDecoder()
      const { readable, writable } = new TransformStream<Uint8Array, string>({
        transform(chunk, controller) {
          const id = /"_tag":"Request","id":(\d+)/.exec(decoder.decode(chunk))?.[1]
          if (id === undefined) return
          const exit = { _tag: "Exit", requestId: Number(id), exit: { _tag: "Success", value: status } }
          controller.enqueue(`${JSON.stringify(exit)}\n`)
        }
      })
      return { readable, writable }
    })
  )
)

it.layer(FinderClientFrom(socket).pipe(Layer.provideMerge(ConnectionLayer)))("FinderClient over a socket", (it) => {
  it.effect("carries a call both ways and counts the connection", () =>
    Effect.gen(function* () {
      const client = yield* FinderClient
      expect(yield* client.AppStatus()).toEqual(status)
      expect(yield* SubscriptionRef.get((yield* Connection).state)).toEqual({ online: true, epoch: 1 })
    })
  )
})

it("dials the page's own origin, encrypted when the page is", () => {
  expect(SocketUrl({ protocol: "http:", host: "127.0.0.1:8080" })).toBe("ws://127.0.0.1:8080/rpc")
  expect(SocketUrl({ protocol: "https:", host: "files.example" })).toBe("wss://files.example/rpc")
})

it.effect("tries a lost connection again at once when it is asked to", () =>
  Effect.gen(function* () {
    let dialed = 0
    const dead = Layer.succeed(
      Socket.Socket,
      Socket.make({
        reader: Effect.suspend(() => {
          dialed++
          return Effect.fail(
            new Socket.SocketError({ reason: new Socket.SocketOpenError({ kind: "Unknown", cause: "down" }) })
          )
        }),
        writer: Effect.succeed({ write: () => Effect.void, writeAll: () => Effect.void })
      })
    )
    const context = yield* Layer.build(FinderClientFrom(dead).pipe(Layer.provideMerge(ConnectionLayer)))
    const { retry } = Context.get(context, Connection)
    const settle = Effect.repeat(Effect.yieldNow, { times: 50 })
    yield* TestClock.adjust("20 seconds")
    const before = dialed
    yield* retry
    yield* settle
    expect(dialed).toBe(before + 1)
    // The pause begins anew, and ends by itself too.
    yield* TestClock.adjust("20 seconds")
    expect(dialed).toBeGreaterThan(before + 1)
  })
)
