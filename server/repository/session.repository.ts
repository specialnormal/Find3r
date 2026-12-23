import { Clock, Context, Deferred, Effect, Layer, Redacted } from "effect"
import { SecureRandom } from "effect/crypto"
import { Base64Url } from "effect/encoding"

export type SessionToken = Redacted.Redacted<string>

/** Sessions and login attempts, held in this process only. A restart signs everyone out. */
export interface SessionRepositoryInterface {
  /** Opens a session with 256 random bits. */
  readonly create: (expiresEpoch: number) => Effect.Effect<SessionToken>
  /** True for an open session that has not expired. */
  readonly check: (token: SessionToken) => Effect.Effect<boolean>
  /** Ends the session and wakes every `ended`. Repeatable. */
  readonly revoke: (token: SessionToken) => Effect.Effect<void>
  /** Returns when the session is revoked or expires, at once if it is not open. Sockets race against it. */
  readonly ended: (token: SessionToken) => Effect.Effect<void>
  /** Records a failed login and returns how many this client had within the window, this one included. */
  readonly recordAttempt: (client: string, windowMillis: number) => Effect.Effect<number>
  /** Failed logins within the window, and when the oldest of them leaves it. */
  readonly countAttempt: (
    client: string,
    windowMillis: number
  ) => Effect.Effect<{ readonly count: number; readonly retryAfterMillis: number }>
  readonly clearAttempt: (client: string) => Effect.Effect<void>
}

export class SessionRepository extends Context.Service<SessionRepository, SessionRepositoryInterface>()(
  "find3r/SessionRepository"
) {}

const TokenSize = 32

export const SessionLayer = Layer.effect(
  SessionRepository,
  Effect.gen(function* () {
    const random = yield* SecureRandom.SecureRandom
    const session = new Map<string, { readonly expiresEpoch: number; readonly done: Deferred.Deferred<void> }>()
    const attempt = new Map<string, ReadonlyArray<number>>()

    /** Forgets old attempts of every client, so strangers cannot fill the memory for good. */
    const sweep = (now: number, windowMillis: number) => {
      for (const [client, epoch] of attempt) {
        const kept = epoch.filter((value) => value > now - windowMillis)
        if (kept.length > 0) attempt.set(client, kept)
        else attempt.delete(client)
      }
    }

    return SessionRepository.of({
      create: Effect.fn("SessionRepository.create")(function* (expiresEpoch) {
        const now = yield* Clock.currentTimeMillis
        const done = yield* Deferred.make<void>()
        const token = Base64Url.encode(yield* random.randomBytes(TokenSize))
        for (const [old, found] of session) if (found.expiresEpoch <= now) session.delete(old)
        session.set(token, { expiresEpoch, done })
        return Redacted.make(token)
      }),
      check: (token) =>
        Effect.map(Clock.currentTimeMillis, (now) => (session.get(Redacted.value(token))?.expiresEpoch ?? 0) > now),
      revoke: Effect.fn("SessionRepository.revoke")(function* (token) {
        const found = session.get(Redacted.value(token))
        session.delete(Redacted.value(token))
        if (found) yield* Deferred.succeed(found.done, undefined)
      }),
      ended: Effect.fn("SessionRepository.ended")(function* (token) {
        const found = session.get(Redacted.value(token))
        if (!found) return
        const left = found.expiresEpoch - (yield* Clock.currentTimeMillis)
        yield* Effect.timeoutOption(Deferred.await(found.done), Math.max(left, 0))
      }),
      recordAttempt: (client, windowMillis) =>
        Effect.map(Clock.currentTimeMillis, (now) => {
          sweep(now, windowMillis)
          const kept = [...(attempt.get(client) ?? []), now]
          attempt.set(client, kept)
          return kept.length
        }),
      countAttempt: (client, windowMillis) =>
        Effect.map(Clock.currentTimeMillis, (now) => {
          const kept = (attempt.get(client) ?? []).filter((epoch) => epoch > now - windowMillis)
          return { count: kept.length, retryAfterMillis: kept[0] === undefined ? 0 : kept[0] + windowMillis - now }
        }),
      clearAttempt: (client) => Effect.sync(() => void attempt.delete(client))
    })
  })
)
