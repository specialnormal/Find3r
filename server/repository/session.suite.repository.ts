import { expect, it } from "@effect/vitest"
import { Clock, Effect, Fiber, Redacted, type Layer } from "effect"
import { TestClock } from "effect/testing"
import { describe } from "vitest"

import { SessionRepository } from "./session.repository"

/** What every `SessionRepository` must do. */
export const SessionSuite = <E>(name: string, layer: Layer.Layer<SessionRepository, E>) =>
  describe(`${name} session repository`, () => {
    it.effect("ends a session by revocation and by age, and wakes its socket", () =>
      Effect.gen(function* () {
        const session = yield* SessionRepository
        const now = yield* Clock.currentTimeMillis
        const first = yield* session.create(now + 1_000)
        const second = yield* session.create(now + 1_000)
        expect(Redacted.value(first)).not.toBe(Redacted.value(second))
        const revoked = yield* Effect.forkChild(session.ended(first), { startImmediately: true })
        const expired = yield* Effect.forkChild(session.ended(second), { startImmediately: true })
        yield* session.revoke(first)
        yield* session.revoke(first)
        yield* Fiber.join(revoked)
        expect([yield* session.check(first), yield* session.check(second)]).toEqual([false, true])
        yield* TestClock.adjust(1_000)
        yield* Fiber.join(expired)
        expect(yield* session.check(second)).toBe(false)
        yield* session.ended(Redacted.make("unknown"))
      }).pipe(Effect.provide(layer))
    )

    it.effect("counts failed logins per client within the window", () =>
      Effect.gen(function* () {
        const session = yield* SessionRepository
        expect(yield* session.countAttempt("a", 1_000)).toEqual({ count: 0, retryAfterMillis: 0 })
        expect(yield* session.recordAttempt("a", 1_000)).toBe(1)
        yield* TestClock.adjust(400)
        expect(yield* session.recordAttempt("a", 1_000)).toBe(2)
        expect(yield* session.countAttempt("a", 1_000)).toEqual({ count: 2, retryAfterMillis: 600 })
        expect((yield* session.countAttempt("b", 1_000)).count).toBe(0)
        yield* TestClock.adjust(600)
        expect((yield* session.countAttempt("a", 1_000)).count).toBe(1)
        yield* session.clearAttempt("a")
        expect((yield* session.countAttempt("a", 1_000)).count).toBe(0)
      }).pipe(Effect.provide(layer))
    )
  })
