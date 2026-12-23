import { Clock, Deferred, Effect, Layer, Redacted } from "effect"

import { SessionRepository } from "./session.repository"

/** Sessions with predictable tokens `session-1`, `session-2` and so on. Time comes from the Clock. */
export const SessionMemoryLayer = Layer.sync(SessionRepository, () => {
  const session = new Map<string, { readonly expiresEpoch: number; readonly done: Deferred.Deferred<void> }>()
  const attempt = new Map<string, number[]>()
  let serial = 0

  const recent = (client: string, windowMillis: number) =>
    Effect.map(Clock.currentTimeMillis, (now) => {
      const kept = (attempt.get(client) ?? []).filter((epoch) => epoch > now - windowMillis)
      attempt.set(client, kept)
      return { kept, now }
    })

  return SessionRepository.of({
    create: (expiresEpoch) =>
      Effect.map(Deferred.make<void>(), (done) => {
        const token = `session-${++serial}`
        session.set(token, { expiresEpoch, done })
        return Redacted.make(token)
      }),
    check: (token) =>
      Effect.map(Clock.currentTimeMillis, (now) => (session.get(Redacted.value(token))?.expiresEpoch ?? 0) > now),
    revoke: (token) =>
      Effect.suspend(() => {
        const found = session.get(Redacted.value(token))
        session.delete(Redacted.value(token))
        return found ? Effect.asVoid(Deferred.succeed(found.done, undefined)) : Effect.void
      }),
    ended: (token) =>
      Effect.gen(function* () {
        const found = session.get(Redacted.value(token))
        if (!found) return
        const left = found.expiresEpoch - (yield* Clock.currentTimeMillis)
        yield* Effect.timeoutOption(Deferred.await(found.done), Math.max(left, 0))
      }),
    recordAttempt: (client, windowMillis) =>
      Effect.map(recent(client, windowMillis), ({ kept, now }) => kept.push(now)),
    countAttempt: (client, windowMillis) =>
      Effect.map(recent(client, windowMillis), ({ kept, now }) => ({
        count: kept.length,
        retryAfterMillis: kept[0] === undefined ? 0 : kept[0] + windowMillis - now
      })),
    clearAttempt: (client) => Effect.sync(() => void attempt.delete(client))
  })
})
