import { expect, it } from "@effect/vitest"
import { Effect, Layer, Redacted } from "effect"
import { SecureRandom } from "effect/crypto"
import { TestClock } from "effect/testing"

import { SessionLayer, SessionRepository } from "./session.repository"
import { SessionSuite } from "./session.suite.repository"

const layer = Layer.provide(SessionLayer, SecureRandom.layerWebCrypto)

SessionSuite("process", layer)

it.effect("gives out 256 random bits that fit in a cookie", () =>
  Effect.gen(function* () {
    const session = yield* SessionRepository
    const token = yield* session.create(1_000)
    expect(Redacted.value(token)).toMatch(/^[\w-]{43}$/)
    expect(String(token)).not.toContain(Redacted.value(token))
  }).pipe(Effect.provide(layer))
)

it.effect("keeps open sessions while old ones are swept", () =>
  Effect.gen(function* () {
    const session = yield* SessionRepository
    const [short, long] = [yield* session.create(1_000), yield* session.create(9_000)]
    yield* TestClock.adjust(2_000)
    yield* session.create(9_000)
    expect([yield* session.check(short), yield* session.check(long)]).toEqual([false, true])
    yield* session.recordAttempt("a", 1_000)
    yield* TestClock.adjust(2_000)
    yield* session.recordAttempt("b", 1_000)
    expect((yield* session.countAttempt("a", 9_000)).count).toBe(0)
  }).pipe(Effect.provide(layer))
)
