import { expect, it, vi } from "@effect/vitest"
import { Effect, Layer, Redacted } from "effect"
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http"

import { PreviewBound } from "@/shared/config/preview.config"
import { ContentMode } from "@/shared/config/transfer.config"
import { LoginLimited, LoginRefused, SessionExpired, UploadNotFound } from "@/shared/dto/error.dto"
import { ObjectKey } from "@/shared/dto/key.dto"
import { UploadId } from "@/shared/dto/upload.dto"

import { Content, ContentError, ContentLayer, ContentReason } from "./content.adapter"
import { SampleBucket, SampleRemoteId } from "./finder.memory.adapter"

// Relative addresses resolve against the page, which this runtime does not have.
vi.stubGlobal("location", new URL("http://files.test/"))

const uploadId = UploadId.make("7a0c0f5e-6d0a-4c57-9a53-0f3c3c1a7d11")

const serve = (
  answer: (method: string, url: string, header: Readonly<Record<string, string>>) => Response | undefined
) =>
  ContentLayer.pipe(
    Layer.provide(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) => {
          const response = answer(request.method, request.url, request.headers)
          return response
            ? Effect.succeed(HttpClientResponse.fromWeb(request, response))
            : Effect.fail(
                new HttpClientError.HttpClientError({ reason: new HttpClientError.TransportError({ request }) })
              )
        })
      )
    )
  )
const json = (value: unknown, status = 200) => Response.json(value, { status })
const login = { password: Redacted.make("open sesame") }

it.effect("reads the session and marks every request as its own", () =>
  Effect.gen(function* () {
    const content = yield* Content
    expect(yield* content.session).toEqual({ passwordRequired: true, authenticated: false })
    yield* content.login(login)
    yield* content.logout
    yield* content.uploadPart(uploadId, 2, new Blob(["part"]))
  }).pipe(
    Effect.provide(
      serve((method, url, header) => {
        if (header["x-find3r-client"] !== "1") return json({}, 403)
        if (method === "GET" && url === "/session") return json({ passwordRequired: true, authenticated: false })
        if (method === "PUT" && url === `/content/upload/${uploadId}/2`) return new Response(null, { status: 204 })
        return method === "POST" && url.startsWith("/session/") ? new Response(null, { status: 204 }) : json({}, 404)
      })
    )
  )
)

it.effect.each([
  { name: "a wrong password", response: () => json({ _tag: "LoginRefused" }, 401), error: new LoginRefused() },
  {
    name: "too many attempts",
    response: () => json({ _tag: "LoginLimited", retryAfterMillis: 5_000 }, 429),
    error: new LoginLimited({ retryAfterMillis: 5_000 })
  },
  {
    name: "a proxy's error page",
    response: () => new Response("<h1>Bad gateway</h1>", { status: 502 }),
    error: new ContentError({ reason: ContentReason.UNAVAILABLE, detail: "The server answered with status 502." })
  },
  {
    name: "a lost connection",
    response: () => undefined,
    error: new ContentError({ reason: ContentReason.NETWORK, detail: "The server did not answer." })
  }
])("tells $name apart at login", ({ error, response }) =>
  Effect.gen(function* () {
    const content = yield* Content
    expect(yield* Effect.flip(content.login(login))).toEqual(error)
  }).pipe(Effect.provide(serve(response)))
)

it.effect("reports an ended session, a refused part and an upload the server let go of", () =>
  Effect.gen(function* () {
    const content = yield* Content
    expect(yield* Effect.flip(content.uploadPart(uploadId, 1, new Blob()))).toEqual(new SessionExpired())
    expect(yield* Effect.flip(content.uploadPart(uploadId, 2, new Blob()))).toMatchObject({ reason: "rejected" })
    expect(yield* Effect.flip(content.uploadPart(uploadId, 3, new Blob()))).toEqual(new UploadNotFound({ uploadId }))
    expect(yield* Effect.flip(content.logout)).toMatchObject({ reason: "rejected" })
    expect(yield* Effect.flip(content.session)).toMatchObject({ reason: "network" })
  }).pipe(
    Effect.provide(
      serve((_, url) => {
        if (url === "/session") return new Response("not json")
        if (url.endsWith("/3")) return json({ _tag: "UploadNotFound", uploadId }, 404)
        return url.endsWith("/1") || url.endsWith("logout") ? json({ _tag: "SessionExpired" }, 401) : json({}, 413)
      })
    )
  )
)

it.effect("builds a same-origin address that keeps the key's exact bytes", () =>
  Effect.gen(function* () {
    const { objectUrl } = yield* Content
    const key = ObjectKey.make("trip/%FF%20a.bin")
    const url = objectUrl({
      remote: SampleRemoteId,
      bucket: SampleBucket,
      key,
      mode: ContentMode.INLINE,
      bound: PreviewBound.NONE
    })
    expect(new URLSearchParams(url.split("?")[1]).get("key")).toBe(key)
  }).pipe(Effect.provide(serve(() => undefined)))
)
it.effect("an upload refused because of a reservation shows the key and release time", () =>
  Effect.gen(function* () {
    const failure = yield* Effect.flip((yield* Content).uploadPart(uploadId, 1, new Blob(["a"])))
    const detail = "to/a is free again after 1 Jan 1970, 08:00."
    expect(failure).toMatchObject({ _tag: "ContentError", reason: ContentReason.REJECTED, detail })
  }).pipe(
    Effect.provide(
      serve(() =>
        json({ _tag: "UploadRejected", reason: "reserved", detail: "to/a is free again after 1 Jan 1970, 08:00." }, 422)
      )
    )
  )
)
