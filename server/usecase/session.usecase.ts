import { Clock, Context, Effect, Layer, Option, Redacted, Semaphore } from "effect"
import { Kdf, Password } from "effect/crypto"

import { SessionLimit } from "@/shared/config/transfer.config"
import { LoginLimited, LoginRefused, SessionExpired } from "@/shared/dto/error.dto"
import type { LoginRequest, SessionState } from "@/shared/dto/session.dto"

import { RuntimeConfig } from "../config/runtime.config"
import { SessionRepository } from "../repository/session.repository"
import { ClientKey } from "./address.usecase"

/** Cookie value. Undefined when the request carried none. */
export type SessionCookie = Redacted.Redacted<string> | undefined

export interface SessionUsecaseInterface {
  readonly state: (cookie: SessionCookie) => Effect.Effect<SessionState>
  /** Compares in constant time. `client` is the peer address and is rate limited. */
  readonly login: (
    request: LoginRequest,
    client: string
  ) => Effect.Effect<
    { readonly token: Redacted.Redacted<string>; readonly expiresEpoch: number },
    LoginRefused | LoginLimited
  >
  /** Run on every RPC and every content request. Always succeeds when no password is configured. */
  readonly check: (cookie: SessionCookie) => Effect.Effect<void, SessionExpired>
  readonly logout: (cookie: SessionCookie) => Effect.Effect<void>
  /** Returns when the session ends, so the WebSocket can be closed. Never returns when no password is configured. */
  readonly ended: (cookie: SessionCookie) => Effect.Effect<void>
}

export class SessionUsecase extends Context.Service<SessionUsecase, SessionUsecaseInterface>()(
  "find3r/SessionUsecase"
) {}

/** Hashes in progress at once. Each one takes 64 MiB. */
const HashLimit = 2

/** Keyboards compose accents differently, so both sides are brought to one Unicode form. */
const normalize = (password: Redacted.Redacted<string>) => Redacted.make(Redacted.value(password).normalize("NFC"))

export const SessionUsecaseLayer = Layer.effect(
  SessionUsecase,
  Effect.gen(function* () {
    const session = yield* SessionRepository
    const crypto = yield* Password.Password
    const { password } = yield* RuntimeConfig
    // A failure here means the runtime lacks the algorithm, which no request can repair.
    const hash = Option.isSome(password) ? yield* Effect.orDie(crypto.hash(normalize(password.value))) : undefined
    const gate = yield* Semaphore.make(HashLimit)

    const isOpen = (cookie: SessionCookie) => {
      if (hash === undefined) return Effect.succeed(true)
      return cookie ? session.check(cookie) : Effect.succeed(false)
    }
    const limited = (client: string) =>
      Effect.flatMap(session.countAttempt(client, SessionLimit.LOGIN_WINDOW_MILLIS), ({ count, retryAfterMillis }) =>
        count >= SessionLimit.LOGIN_ATTEMPT ? Effect.fail(new LoginLimited({ retryAfterMillis })) : Effect.void
      )

    return SessionUsecase.of({
      state: (cookie) =>
        Effect.map(isOpen(cookie), (authenticated) => ({ passwordRequired: hash !== undefined, authenticated })),
      login: Effect.fn("SessionUsecase.login")(function* (request, address) {
        const client = ClientKey(address)
        if (hash === undefined) return yield* new LoginRefused()
        yield* limited(client)
        // Counted before the slow comparison, so guesses sent together cannot all pass the check above.
        const count = yield* session.recordAttempt(client, SessionLimit.LOGIN_WINDOW_MILLIS)
        if (count > SessionLimit.LOGIN_ATTEMPT) yield* limited(client)
        const valid = yield* gate.withPermit(Effect.orDie(crypto.verify(normalize(request.password), hash)))
        if (!valid) return yield* new LoginRefused()
        yield* session.clearAttempt(client)
        const expiresEpoch = (yield* Clock.currentTimeMillis) + SessionLimit.AGE_MILLIS
        return { token: yield* session.create(expiresEpoch), expiresEpoch }
      }),
      check: (cookie) =>
        Effect.flatMap(isOpen(cookie), (open) => (open ? Effect.void : Effect.fail(new SessionExpired()))),
      logout: (cookie) => (cookie ? session.revoke(cookie) : Effect.void),
      ended: (cookie) => {
        if (hash === undefined) return Effect.never
        return cookie ? session.ended(cookie) : Effect.void
      }
    })
  })
).pipe(Layer.provide(Password.layer({ algorithm: Kdf.argon2id() })))
