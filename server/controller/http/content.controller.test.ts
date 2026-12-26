import { expect, it } from "@effect/vitest"
import { Cause, Effect, ErrorReporter, Layer, Option, Stream } from "effect"
import { HttpRouter } from "effect/http"

import { RuntimeConfig } from "@/server/config/runtime.config"
import { SessionUsecase } from "@/server/usecase/session.usecase"
import { TransferUsecase, type Content } from "@/server/usecase/transfer.usecase"
import { AppHost } from "@/shared/config/app.config"
import { ProviderReason, RemoteReason, StateReason, UploadReason } from "@/shared/config/error.config"
import { HttpHeader, HttpRoute, SessionLimit } from "@/shared/config/transfer.config"
import {
  ObjectChanged,
  ObjectNotFound,
  ObjectUnaddressable,
  ProviderError,
  RemoteInvalid,
  RemoteNotFound,
  SessionExpired,
  StateError,
  UploadRejected
} from "@/shared/dto/error.dto"
import { ObjectKey } from "@/shared/dto/key.dto"

import { ContentControllerLayer } from "./content.controller"
import { HeaderLayer, HttpSetting, ToFailure } from "./guard.controller"

const uuid = "0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11"
const host = "127.0.0.1:8080"
const cookie = `${SessionLimit.COOKIE}=good`
const trusted = { cookie, origin: `http://${host}`, [HttpHeader.CLIENT]: HttpHeader.CLIENT_VALUE }
const failure = (reason: ProviderError["reason"]) => new ProviderError({ reason, detail: "refused", status: null })

const image: Content = {
  contentType: "image/png",
  disposition: "inline; filename=\"a.png\"; filename*=UTF-8''a.png",
  contentEncoding: Option.none(),
  etag: '"v1"',
  size: 5,
  range: Option.none(),
  length: 5,
  body: Stream.succeed(new TextEncoder().encode("hello"))
}
const part: Content = {
  ...image,
  range: Option.some({ start: 1, end: 3 }),
  length: 3,
  body: Stream.succeed(new TextEncoder().encode("ell"))
}

const serve = Effect.fnUntraced(function* (option: Partial<TransferUsecase["Service"]>) {
  const session = Layer.mock(SessionUsecase, {
    check: (cookie) => (cookie === undefined ? Effect.fail(new SessionExpired()) : Effect.void)
  })
  const web = HttpRouter.toWebHandler(
    Layer.merge(ContentControllerLayer, HeaderLayer).pipe(
      Layer.provide(session),
      Layer.provide(Layer.mock(TransferUsecase, option)),
      Layer.provide(Layer.succeed(HttpSetting, { origin: Option.none() })),
      Layer.provide(Layer.succeed(RuntimeConfig, { host: AppHost.WEB, password: Option.none() }))
    ),
    { disableLogger: true }
  )
  yield* Effect.addFinalizer(() => Effect.promise(web.dispose))
  return (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers)
    headers.set("host", host)
    return Effect.promise(() => web.handler(new Request(`http://${host}${path}`, { ...init, headers })))
  }
})
const query = (key = "a%20b%2Bc.png", mode = "inline") =>
  `${HttpRoute.OBJECT}?${new URLSearchParams({ remote: uuid, bucket: "photo", key, mode })}`
const text = (response: Response) => Effect.promise(() => response.text())

it.effect("serves an object with its exact length behind a sandbox", () =>
  Effect.gen(function* () {
    const asked: unknown[] = []
    const send = yield* serve({
      open: (query, range) =>
        Effect.as(
          Effect.sync(() => asked.push(query, range)),
          image
        )
    })
    const response = yield* send(query(), { headers: { cookie } })
    expect(asked).toEqual([
      { remote: uuid, bucket: "photo", key: "a%20b%2Bc.png", mode: "inline", bound: "none" },
      Option.none()
    ])
    expect([response.status, yield* text(response)]).toEqual([200, "hello"])
    expect(Object.fromEntries(response.headers)).toMatchObject({
      "content-type": "image/png",
      "content-length": "5",
      "content-disposition": image.disposition,
      "accept-ranges": "bytes",
      etag: '"v1"',
      "x-content-type-options": "nosniff",
      "cache-control": "private, no-store, no-transform"
    })
    expect(response.headers.get("content-security-policy")).toMatch(/^default-src 'none';.*sandbox/)
    expect(response.headers.has("content-encoding")).toBe(false)
  }).pipe(Effect.scoped)
)

it.effect("lifts the sandbox for a PDF only, by the type that was allowed", () =>
  Effect.gen(function* () {
    const policy = (contentType: string) =>
      Effect.gen(function* () {
        const send = yield* serve({ open: () => Effect.succeed({ ...image, contentType }) })
        const { headers } = yield* send(query(), { headers: { cookie } })
        expect(headers.get("x-content-type-options")).toBe("nosniff")
        return [headers.get("content-type"), headers.get("content-security-policy") ?? ""] as const
      })
    const [type, open] = yield* policy("application/pdf")
    expect(type).toBe("application/pdf")
    expect(open).not.toContain("sandbox")
    expect(open).toMatch(/^default-src 'none';.*frame-ancestors 'self'$/)
    for (const other of ["image/png", "text/plain", "text/html", "application/pdf; a=b", "Application/PDF"]) {
      expect((yield* policy(other))[1]).toMatch(/; sandbox$/)
    }
  }).pipe(Effect.scoped)
)

it.effect("answers a range with 206 and passes an encoded object through untouched", () =>
  Effect.gen(function* () {
    const send = yield* serve({
      open: (_, range) =>
        Effect.succeed(Option.isSome(range) ? part : { ...image, contentEncoding: Option.some("gzip") })
    })
    const ranged = yield* send(query(), { headers: { cookie, range: "bytes=1-3" } })
    expect([ranged.status, ranged.headers.get("content-range"), ranged.headers.get("content-length")]).toEqual([
      206,
      "bytes 1-3/5",
      "3"
    ])
    expect(yield* text(ranged)).toBe("ell")
    const encoded = yield* send(query(), { headers: { cookie } })
    expect([encoded.headers.get("content-encoding"), encoded.headers.get("content-length")]).toEqual(["gzip", "5"])
    expect(yield* text(encoded)).toBe("hello")
  }).pipe(Effect.scoped)
)

it.effect("sends the whole object when a resumed download names another version", () =>
  Effect.gen(function* () {
    let etag = '"v1"'
    const send = yield* serve({
      open: (_, range) =>
        Option.match(range, {
          onNone: () => Effect.succeed({ ...image, etag }),
          onSome: (text) =>
            text === "bytes=9-" ? Effect.fail(failure(ProviderReason.INVALID_RANGE)) : Effect.succeed({ ...part, etag })
        })
    })
    const resume = (known: string, range = "bytes=1-3") =>
      Effect.map(send(query(), { headers: { cookie, range, "if-range": known } }), (response) => response.status)
    expect(yield* resume('"v1"')).toBe(206)
    expect(yield* resume('"v0"')).toBe(200)
    expect(yield* resume('W/"v1"')).toBe(200)
    // None of these proves that the half which is there belongs to the same bytes, also when it is equal.
    for (const loose of ['W/"v1"', '""', "v1", "Wed, 23 Dec 2026 05:00:00 GMT"]) {
      etag = loose
      expect(yield* resume(loose), loose).toBe(200)
    }
    expect(yield* resume('"v0"', "bytes=9-")).toBe(200)
  }).pipe(Effect.scoped)
)

it.effect("never serves an unlisted type inline, whatever the layer below says", () =>
  Effect.gen(function* () {
    for (const contentType of ["image/svg+xml", "text/html", "text/html; charset=utf-8", "constructor"]) {
      const send = yield* serve({ open: () => Effect.succeed({ ...image, contentType }) })
      const response = yield* send(query(), { headers: { cookie } })
      expect(response.headers.get("content-type")).toBe("application/octet-stream")
      expect(response.headers.get("content-disposition")).toBe(image.disposition.replace("inline", "attachment"))
    }
    const send = yield* serve({ open: () => Effect.succeed({ ...image, contentType: "text/plain" }) })
    // Without a charset browsers guess, which garbles Thai.
    expect((yield* send(query(), { headers: { cookie } })).headers.get("content-type")).toBe(
      "text/plain; charset=utf-8"
    )
  }).pipe(Effect.scoped)
)

it.effect("refuses an object without a session, from another site, or with a bad query", () =>
  Effect.gen(function* () {
    const send = yield* serve({})
    const status = (path: string, headers: Record<string, string>) =>
      Effect.map(send(path, { headers }), (response) => response.status)
    expect(yield* status(query(), {})).toBe(401)
    expect(yield* status(query(), { cookie, "sec-fetch-site": "cross-site" })).toBe(403)
    expect(yield* status(query(), { cookie, "sec-fetch-site": "same-site" })).toBe(403)
    expect(yield* status(query("a b"), { cookie })).toBe(400)
    expect(yield* status(query("a", "raw"), { cookie })).toBe(400)
    expect(yield* status(HttpRoute.OBJECT, { cookie })).toBe(400)
  }).pipe(Effect.scoped)
)

it.effect("maps failures so the client knows whether to try again", () =>
  Effect.gen(function* () {
    for (const [error, status] of [
      [new ObjectNotFound({ key: "a" }), 404],
      [failure(ProviderReason.INVALID_RANGE), 416],
      [failure(ProviderReason.ACCESS_DENIED), 403],
      [failure(ProviderReason.THROTTLED), 503],
      [new RemoteNotFound({ remoteId: uuid }), 404],
      [new RemoteInvalid({ reason: RemoteReason.BROKEN, detail: "unreadable" }), 409],
      [new ObjectChanged({ key: ObjectKey.make("a") }), 409],
      [new ObjectUnaddressable({ key: "a/../b" }), 422],
      [new StateError({ reason: StateReason.READ, detail: "disk" }), 500]
    ] as const) {
      const send = yield* serve({ open: () => Effect.fail(error) })
      const response = yield* send(query(), { headers: { cookie } })
      expect(response.status).toBe(status)
      expect(yield* Effect.promise(() => response.json())).toMatchObject({ _tag: error._tag })
    }
  }).pipe(Effect.scoped)
)

it.effect("lets the reporter hear of a failure that ends in an answer", () =>
  Effect.gen(function* () {
    const heard: unknown[] = []
    const reporter: ErrorReporter.ErrorReporter = {
      [ErrorReporter.TypeId]: ErrorReporter.TypeId,
      report: ({ cause }) => heard.push(Cause.squash(cause))
    }
    const error = failure(ProviderReason.UNREACHABLE)
    yield* ToFailure(error).pipe(Effect.provideService(ErrorReporter.CurrentErrorReporters, new Set([reporter])))
    expect(heard).toEqual([error])
  })
)

it.effect("forwards one bounded part with its declared length", () =>
  Effect.gen(function* () {
    const received: unknown[] = []
    const send = yield* serve({
      receivePart: (target, declared, body) =>
        Effect.map(Stream.mkString(Stream.decodeText(body)), (text) => void received.push(target, declared, text))
    })
    const put = (path: string, headers: Record<string, string> = {}, extra: Record<string, string> = trusted) =>
      Effect.map(
        send(`${HttpRoute.UPLOAD}/${path}`, { method: "PUT", body: "hello", headers: { ...extra, ...headers } }),
        (response) => response.status
      )
    const length = { "content-length": "5" }
    expect(yield* put(`${uuid}/2`, length)).toBe(204)
    expect(received).toEqual([{ id: uuid, part: 2 }, 5, "hello"])
    expect(yield* put(`${uuid}/2`)).toBe(411)
    expect(yield* put(`${uuid}/2`, { "content-length": "-5" })).toBe(411)
    expect(yield* put(`${uuid}/2`, { "content-length": String(1024 ** 4) })).toBe(413)
    expect(yield* put(`${uuid}/0`, length)).toBe(400)
    expect(yield* put(`${uuid}/10001`, length)).toBe(400)
    expect(yield* put("nope/1", length)).toBe(400)
    expect(yield* put(`${uuid}/2`, length, { cookie })).toBe(403)
    expect(yield* put(`${uuid}/2`, length, { ...trusted, cookie: "" })).toBe(401)
    expect(received).toHaveLength(3)
  }).pipe(Effect.scoped)
)

it.effect("reports a refused part", () =>
  Effect.gen(function* () {
    const send = yield* serve({
      receivePart: () => Effect.fail(new UploadRejected({ reason: UploadReason.PART_SIZE, detail: "short" }))
    })
    const response = yield* send(`${HttpRoute.UPLOAD}/${uuid}/1`, {
      method: "PUT",
      body: "a",
      headers: { ...trusted, "content-length": "1" }
    })
    expect([response.status, yield* Effect.promise(() => response.json())]).toEqual([
      422,
      { _tag: "UploadRejected", reason: "part-size", detail: "short" }
    ])
  }).pipe(Effect.scoped)
)
