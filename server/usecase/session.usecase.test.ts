import { expect, it } from "@effect/vitest"
import { Effect, Fiber, Layer, Option, Redacted } from "effect"
import { Digest, Kdf } from "effect/crypto"
import { TestClock } from "effect/testing"

import { AppHost } from "@/shared/config/app.config"
import { SessionLimit } from "@/shared/config/transfer.config"

import { RuntimeConfig } from "../config/runtime.config"
import { SessionMemoryLayer } from "../repository/session.memory.repository"
import { SessionUsecase, SessionUsecaseLayer } from "./session.usecase"

/** Fails if the session layer tries to derive a password with a KDF. */
const forbidKdf = Layer.succeed(
  Kdf.Kdf,
  Kdf.Kdf.of({
    derive: () => Effect.die("Kdf.derive must not be called")
  })
)
const layerWith = (password: Option.Option<string>) =>
  SessionUsecaseLayer.pipe(
    Layer.provide([
      SessionMemoryLayer,
      Digest.layerWebCrypto,
      forbidKdf,
      Layer.succeed(RuntimeConfig, { host: AppHost.WEB, password: Option.map(password, (text) => Redacted.make(text)) })
    ])
  )
const secured = layerWith(Option.some("caf\u00e9"))
const attempt = (password: string, client = "10.0.0.1") =>
  Effect.flatMap(SessionUsecase, (session) => session.login({ password: Redacted.make(password) }, client))

it.effect("opens a session for the right password and ends it by logout", () =>
  Effect.gen(function* () {
    const session = yield* SessionUsecase
    expect((yield* Effect.flip(attempt("cafe")))._tag).toBe("LoginRefused")
    expect(yield* session.state(undefined)).toEqual({ passwordRequired: true, authenticated: false })
    const { expiresEpoch, token } = yield* attempt("caf\u00e9")
    expect(expiresEpoch).toBe(SessionLimit.AGE_MILLIS)
    yield* session.check(token)
    expect(yield* session.state(token)).toEqual({ passwordRequired: true, authenticated: true })
    const socket = yield* Effect.forkChild(session.ended(token), { startImmediately: true })
    yield* session.logout(token)
    yield* session.logout(undefined)
    yield* Fiber.join(socket)
    expect((yield* Effect.flip(session.check(token)))._tag).toBe("SessionExpired")
    expect((yield* Effect.flip(session.check(undefined)))._tag).toBe("SessionExpired")
    yield* session.ended(undefined)
  }).pipe(Effect.provide(secured))
)

it.effect("accepts the password as another keyboard composes it", () =>
  Effect.asVoid(attempt("cafe\u0301")).pipe(Effect.provide(secured))
)

it.effect("matches NFC-normalized Unicode passwords and rejects distinct ones", () =>
  Effect.gen(function* () {
    yield* attempt("ma\u00f1ana🔒")
    yield* attempt("man\u0303ana🔒")
    expect((yield* Effect.flip(attempt("manana🔒")))._tag).toBe("LoginRefused")
    expect((yield* Effect.flip(attempt("ma\u00f1ana")))._tag).toBe("LoginRefused")
  }).pipe(Effect.provide(layerWith(Option.some("man\u0303ana🔒"))))
)

it.effect("builds without calling any KDF", () =>
  Effect.gen(function* () {
    const session = yield* SessionUsecase
    expect(yield* session.state(undefined)).toEqual({ passwordRequired: true, authenticated: false })
    yield* attempt("caf\u00e9")
  }).pipe(Effect.provide(layerWith(Option.some("caf\u00e9"))))
)

it.effect("ends a session by age", () =>
  Effect.gen(function* () {
    const session = yield* SessionUsecase
    const { token } = yield* attempt("caf\u00e9")
    yield* TestClock.adjust(SessionLimit.AGE_MILLIS - 1)
    yield* session.check(token)
    yield* TestClock.adjust(1)
    expect((yield* Effect.flip(session.check(token)))._tag).toBe("SessionExpired")
  }).pipe(Effect.provide(secured))
)

it.effect("limits one client, even with the right password, until the window passes", () =>
  Effect.gen(function* () {
    for (let count = 0; count < SessionLimit.LOGIN_ATTEMPT; count++) {
      expect((yield* Effect.flip(attempt("no")))._tag).toBe("LoginRefused")
      yield* TestClock.adjust(1_000)
    }
    const limited = yield* Effect.flip(attempt("caf\u00e9", "::ffff:10.0.0.1"))
    expect(limited).toMatchObject({ _tag: "LoginLimited", retryAfterMillis: SessionLimit.LOGIN_WINDOW_MILLIS - 5_000 })
    yield* attempt("caf\u00e9", "10.0.0.2")
    yield* TestClock.adjust(SessionLimit.LOGIN_WINDOW_MILLIS - 5_000)
    yield* attempt("caf\u00e9")
  }).pipe(Effect.provide(secured))
)

it.effect("does not let parallel guesses slip past the limit", () =>
  Effect.gen(function* () {
    const guess = yield* Effect.forEach(Array.from({ length: 40 }), () => Effect.flip(attempt("no")), {
      concurrency: "unbounded"
    })
    expect(guess.filter(({ _tag }) => _tag === "LoginRefused")).toHaveLength(SessionLimit.LOGIN_ATTEMPT)
    expect(guess.every((error) => error._tag === "LoginRefused" || error.retryAfterMillis > 0)).toBe(true)
  }).pipe(Effect.provide(secured))
)

it.effect("forgets failed attempts after a login", () =>
  Effect.gen(function* () {
    for (let round = 0; round < 3; round++) {
      for (let count = 1; count < SessionLimit.LOGIN_ATTEMPT; count++) yield* Effect.flip(attempt("no"))
      yield* attempt("caf\u00e9")
    }
  }).pipe(Effect.provide(secured))
)

it.effect("lets everyone in when no password is configured", () =>
  Effect.gen(function* () {
    const session = yield* SessionUsecase
    expect(yield* session.state(undefined)).toEqual({ passwordRequired: false, authenticated: true })
    yield* session.check(undefined)
    yield* session.logout(undefined)
    expect((yield* Effect.flip(attempt("any")))._tag).toBe("LoginRefused")
    const socket = yield* Effect.forkChild(session.ended(undefined), { startImmediately: true })
    yield* TestClock.adjust(SessionLimit.AGE_MILLIS * 2)
    expect(socket.pollUnsafe()).toBeUndefined()
    yield* Fiber.interrupt(socket)
  }).pipe(Effect.provide(layerWith(Option.none())))
)
