import { expect, it } from "@effect/vitest"
import { Effect, Fiber, Layer } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { TestClock } from "effect/testing"

import { Link, LinkLayer } from "./link.adapter"

const asked: Array<string> = []
const client = HttpClient.make((request, url) => {
  asked.push(`${request.method} ${url.href} ${JSON.stringify(request.headers)}`)
  if (url.pathname === "/silent") return Effect.never
  const init = { status: 302, headers: { location: "https://b.test/x" } }
  return Effect.succeed(
    HttpClientResponse.fromWeb(request, url.pathname === "/a" ? new Response(null, init) : new Response())
  )
})
const layer = LinkLayer.pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, client)))

it.effect("asks for the head only, names nobody and tells where it leads", () =>
  Effect.gen(function* () {
    const { ask } = yield* Link
    expect(yield* ask("https://a.test/a")).toEqual({ status: 302, location: "https://b.test/x" })
    expect(yield* ask("https://a.test/b")).toEqual({ status: 200, location: null })
    expect(asked).toEqual(["HEAD https://a.test/a {}", "HEAD https://a.test/b {}"])
  }).pipe(Effect.provide(layer))
)

it.effect("does not wait for ever", () =>
  Effect.gen(function* () {
    const { ask } = yield* Link
    const waiting = yield* Effect.forkChild(Effect.flip(ask("https://a.test/silent")))
    yield* TestClock.adjust("10 seconds")
    expect(yield* Fiber.join(waiting)).toMatchObject({ _tag: "LinkError", detail: "TimeoutError" })
  }).pipe(Effect.provide(layer))
)
