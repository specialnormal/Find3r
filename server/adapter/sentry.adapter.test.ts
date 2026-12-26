import { expect, it } from "@effect/vitest"
import { Effect, Fiber, Layer } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { TestClock } from "effect/testing"

import { Sentry, SentryLayer } from "./sentry.adapter"

const asked: Array<unknown> = []
const client = HttpClient.make((request, url) => {
  const { body, headers, method } = request
  asked.push({
    method,
    headers,
    url: url.href,
    body: body._tag === "Uint8Array" ? new TextDecoder().decode(body.body) : ""
  })
  if (url.pathname === "/silent") return Effect.never
  const init = { status: 429, headers: { "retry-after": "7", "x-sentry-rate-limits": "9:error:key" } }
  return Effect.succeed(
    HttpClientResponse.fromWeb(request, url.pathname === "/busy" ? new Response(null, init) : new Response())
  )
})
const layer = SentryLayer.pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, client)))

it.effect("says no more than the envelope, and hears how long to wait", () =>
  Effect.gen(function* () {
    const { post } = yield* Sentry
    const letter = { key: "abc", body: "{}\n" }
    expect(yield* post({ ...letter, address: "https://a.test/busy" })).toEqual({
      status: 429,
      limit: "9:error:key",
      retry: "7"
    })
    expect(yield* post({ ...letter, address: "https://a.test/fine" })).toEqual({
      status: 200,
      limit: null,
      retry: null
    })
    expect(asked[0]).toEqual({
      method: "POST",
      url: "https://a.test/busy",
      body: "{}\n",
      headers: {
        "content-type": "application/x-sentry-envelope",
        "content-length": "3",
        "x-sentry-auth": "Sentry sentry_version=7, sentry_key=abc"
      }
    })
  }).pipe(Effect.provide(layer))
)

it.effect("does not wait for ever", () =>
  Effect.gen(function* () {
    const { post } = yield* Sentry
    const waiting = yield* Effect.forkChild(Effect.flip(post({ address: "https://a.test/silent", key: "", body: "" })))
    yield* TestClock.adjust("5 seconds")
    expect(yield* Fiber.join(waiting)).toMatchObject({ _tag: "SentryError", detail: "TimeoutError" })
  }).pipe(Effect.provide(layer))
)
