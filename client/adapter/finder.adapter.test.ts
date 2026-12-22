import { expect, it } from "@effect/vitest"
import { Effect, Layer, SubscriptionRef } from "effect"
import { Socket } from "effect/socket"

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
