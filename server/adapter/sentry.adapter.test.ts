import { expect, it } from "@effect/vitest"
import { Effect, Fiber, Layer } from "effect"
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http"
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
  const code = url.searchParams.get("code")
  if (code !== null) {
    const cause = Object.assign(new Error("salary"), { code })
    return Effect.fail(
      new HttpClientError.HttpClientError({ reason: new HttpClientError.TransportError({ request, cause }) })
    )
  }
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
    expect(yield* Fiber.join(waiting)).toMatchObject({ reason: "silent", detail: "TimeoutError" })
  }).pipe(Effect.provide(layer))
)

it.effect("tells nobody at all from somebody who fell silent", () =>
  Effect.gen(function* () {
    const { post } = yield* Sentry
    const reasonOf = (code: string) =>
      Effect.map(
        Effect.flip(post({ address: `https://a.test/?code=${code}`, key: "", body: "" })),
        ({ detail, reason }) => {
          expect(detail).toBe("HttpClientError")
          return reason
        }
      )
    for (const code of ["ENOTFOUND", "ECONNREFUSED", "ConnectionRefused"]) expect(yield* reasonOf(code)).toBe("offline")
    // The letter may have left before, or a certificate is wrong.
    for (const code of ["ECONNRESET", "EPROTO", "CERT_HAS_EXPIRED"]) expect(yield* reasonOf(code)).toBe("silent")
  }).pipe(Effect.provide(layer))
)
