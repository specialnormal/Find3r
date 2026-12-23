import { expect, it } from "@effect/vitest"
import { Effect, Layer, Option, Redacted } from "effect"
import { HttpRouter } from "effect/http"

import { RuntimeConfig } from "@/server/config/runtime.config"
import { SessionUsecase } from "@/server/usecase/session.usecase"
import { AppHost } from "@/shared/config/app.config"
import { HttpHeader, HttpRoute, SessionLimit } from "@/shared/config/transfer.config"
import { LoginLimited, LoginRefused } from "@/shared/dto/error.dto"

import { HeaderLayer, HttpSetting } from "./guard.controller"
import { SessionControllerLayer } from "./session.controller"

const expiresEpoch = Date.UTC(2030, 0, 1)

const serve = Effect.fnUntraced(function* (option: { readonly origin?: string; readonly password?: string } = {}) {
  const ended: string[] = []
  const session = Layer.mock(SessionUsecase, {
    state: (cookie) => Effect.succeed({ passwordRequired: true, authenticated: cookie !== undefined }),
    login: (request) => {
      const text = Redacted.value(request.password)
      if (text === "slow") return Effect.fail(new LoginLimited({ retryAfterMillis: 1_500 }))
      if (text !== "right") return Effect.fail(new LoginRefused())
      return Effect.succeed({ token: Redacted.make("token-1"), expiresEpoch })
    },
    logout: (cookie) => Effect.sync(() => void ended.push(cookie === undefined ? "" : Redacted.value(cookie)))
  })
  const web = HttpRouter.toWebHandler(
    Layer.merge(SessionControllerLayer, HeaderLayer).pipe(
      Layer.provide(session),
      Layer.provideMerge(Layer.succeed(HttpSetting, { origin: Option.fromUndefinedOr(option.origin) })),
      Layer.provideMerge(
        Layer.succeed(RuntimeConfig, {
          host: AppHost.WEB,
          password: Option.map(Option.fromUndefinedOr(option.password), (text) => Redacted.make(text))
        })
      )
    ),
    { disableLogger: true }
  )
  yield* Effect.addFinalizer(() => Effect.promise(web.dispose))
  const send = (path: string, init: RequestInit = {}, host = "nas.test:8080") => {
    const headers = new Headers(init.headers)
    headers.set("host", host)
    return Effect.promise(() => web.handler(new Request(`http://${host}${path}`, { ...init, headers })))
  }
  return { send, ended }
})
const trusted = { origin: "http://nas.test:8080", [HttpHeader.CLIENT]: HttpHeader.CLIENT_VALUE }
const login = (password: string, headers: Record<string, string> = trusted) => ({
  method: "POST",
  headers: { ...headers, "content-type": "application/json" },
  body: JSON.stringify({ password })
})

it.effect("sets a strict session cookie and says nothing about the token in the body", () =>
  Effect.gen(function* () {
    const { send } = yield* serve({ password: "right" })
    const response = yield* send(HttpRoute.LOGIN, login("right"))
    expect(response.status).toBe(204)
    const cookie = response.headers.get("set-cookie") ?? ""
    expect(cookie).toContain(`${SessionLimit.COOKIE}=token-1`)
    for (const flag of ["HttpOnly", "SameSite=Strict", "Path=/", "Expires=Tue, 01 Jan 2030"]) {
      expect(cookie).toContain(flag)
    }
    expect(cookie).not.toContain("Secure")
    expect(yield* Effect.promise(() => response.text())).toBe("")
  }).pipe(Effect.scoped)
)

it.effect("marks the cookie Secure when the public origin is https", () =>
  Effect.gen(function* () {
    const { send } = yield* serve({ password: "right", origin: "https://files.test" })
    const response = yield* send(HttpRoute.LOGIN, login("right", { ...trusted, origin: "https://files.test" }))
    expect(response.headers.get("set-cookie")).toContain("Secure")
    // The request's own host is not the public origin.
    expect((yield* send(HttpRoute.LOGIN, login("right"))).status).toBe(403)
  }).pipe(Effect.scoped)
)

it.effect("maps refused, limited, malformed and oversized logins", () =>
  Effect.gen(function* () {
    const { send } = yield* serve({ password: "right" })
    const refused = yield* send(HttpRoute.LOGIN, login("wrong"))
    expect([refused.status, yield* Effect.promise(() => refused.json())]).toEqual([401, { _tag: "LoginRefused" }])
    expect(refused.headers.get("set-cookie")).toBeNull()
    const limited = yield* send(HttpRoute.LOGIN, login("slow"))
    expect([limited.status, limited.headers.get("retry-after")]).toEqual([429, "2"])
    expect(yield* Effect.promise(() => limited.json())).toEqual({ _tag: "LoginLimited", retryAfterMillis: 1_500 })
    const malformed = yield* send(HttpRoute.LOGIN, { ...login(""), body: '{"password":["hunter2"]}' })
    expect(malformed.status).toBe(400)
    expect(yield* Effect.promise(() => malformed.text())).not.toContain("hunter2")
    expect((yield* send(HttpRoute.LOGIN, login("x".repeat(100_000)))).status).toBe(400)
  }).pipe(Effect.scoped)
)

it.effect("refuses a mutation without the page's own origin and the client header", () =>
  Effect.gen(function* () {
    const { send, ended } = yield* serve({ password: "right" })
    const client = { [HttpHeader.CLIENT]: HttpHeader.CLIENT_VALUE }
    for (const headers of [
      {},
      client,
      { origin: "http://nas.test:8080" },
      { ...client, origin: "http://evil.test" },
      { ...client, origin: "http://nas.test:9999" },
      { ...client, origin: "null" }
    ]) {
      for (const path of [HttpRoute.LOGIN, HttpRoute.LOGOUT]) {
        const response = yield* send(path, login("right", headers))
        expect([path, headers, response.status]).toEqual([path, headers, 403])
      }
    }
    expect(ended).toEqual([])
  }).pipe(Effect.scoped)
)

it.effect("reports the session and ends it with an expired cookie", () =>
  Effect.gen(function* () {
    const { send, ended } = yield* serve({ password: "right" })
    const cookie = `${SessionLimit.COOKIE}=token-1`
    const state = yield* send(HttpRoute.SESSION, { headers: { cookie } })
    expect(yield* Effect.promise(() => state.json())).toEqual({ passwordRequired: true, authenticated: true })
    expect(state.headers.get("cache-control")).toBe("no-store")
    expect(state.headers.get("x-content-type-options")).toBe("nosniff")
    const out = yield* send(HttpRoute.LOGOUT, { method: "POST", headers: { ...trusted, cookie } })
    expect([out.status, ended]).toEqual([204, ["token-1"]])
    expect(out.headers.get("set-cookie")).toMatch(/find3r_session=;.*(Max-Age=0|1970)/)
    expect((yield* send(HttpRoute.HEALTH)).status).toBe(200)
    const missing = yield* send("/nowhere")
    expect([missing.status, missing.headers.get("x-content-type-options")]).toEqual([404, "nosniff"])
  }).pipe(Effect.scoped)
)

it.effect("without a password answers only to this machine's own names, against DNS rebinding", () =>
  Effect.gen(function* () {
    const { send } = yield* serve()
    expect((yield* send(HttpRoute.SESSION, {}, "127.0.0.1:8080")).status).toBe(200)
    expect((yield* send(HttpRoute.SESSION, {}, "[::1]:8080")).status).toBe(200)
    expect((yield* send(HttpRoute.SESSION, {}, "rebound.test:8080")).status).toBe(403)
    const headers = { ...trusted, origin: "http://rebound.test:8080" }
    expect((yield* send(HttpRoute.LOGOUT, { method: "POST", headers }, "rebound.test:8080")).status).toBe(403)
  }).pipe(Effect.scoped)
)
