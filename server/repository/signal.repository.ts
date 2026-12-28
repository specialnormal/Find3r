import { Clock, Context, Duration, Effect, Layer, Option } from "effect"
import { SecureRandom } from "effect/crypto"
import { Hex } from "effect/encoding"

import { ReportLimit } from "@/shared/config/report.config"

import { Sentry, SentryReason } from "../adapter/sentry.adapter"
import {
  SignalKind,
  SignalOutcome,
  type Batch,
  type KeptCrash,
  type ReportOrigin,
  type ReportTarget,
  type TrafficBatch
} from "../entity/report.entity"
import { AnswerToPause, CrashToEnvelope, StatusToOutcome, UsageToEnvelope } from "./signal.mapper"

/** Tells sentry.io. Nothing here ever fails or tries again: whoever asks hears what became of it. */
export interface SignalRepositoryInterface {
  /** 32 hexadecimal digits that were never used before and never are again. */
  readonly id: Effect.Effect<string>
  /** Whether it is worth asking: not while sentry.io wants to hear nothing, nor soon after nobody was reached. */
  readonly isOpen: (kind: SignalKind) => Effect.Effect<boolean>
  readonly crash: (kept: KeptCrash) => Effect.Effect<SignalOutcome>
  readonly usage: (batch: Batch | TrafficBatch) => Effect.Effect<SignalOutcome>
}

export class SignalRepository extends Context.Service<SignalRepository, SignalRepositoryInterface>()(
  "find3r/SignalRepository"
) {}

const idSize = 16
const every = Object.values(SignalKind)

/** Without a target nothing is ever sent. */
export const SignalRepositoryFrom = (target: Option.Option<ReportTarget>, origin: ReportOrigin) =>
  Layer.effect(
    SignalRepository,
    Effect.gen(function* () {
      const sentry = yield* Sentry
      const random = yield* SecureRandom.SecureRandom
      /** Until when to be silent. */
      const quiet = new Map<SignalKind, number>()
      const hush = (kind: SignalKind, until: number) => quiet.set(kind, Math.max(until, quiet.get(kind) ?? 0))

      const id = Effect.map(Effect.orDie(random.randomBytes(idSize)), (byte) => Hex.encode(byte))
      const isOpen = (kind: SignalKind) =>
        Effect.map(Clock.currentTimeMillis, (now) => Option.isSome(target) && now >= (quiet.get(kind) ?? 0))

      const send = Effect.fnUntraced(function* (kind: SignalKind, write: (now: number) => string) {
        if (Option.isNone(target) || !(yield* isOpen(kind))) return SignalOutcome.LIMITED
        const { address, key } = target.value
        const body = write(yield* Clock.currentTimeMillis)
        return yield* sentry.post({ address, key, body }).pipe(
          Effect.flatMap((answer) =>
            Effect.map(Clock.currentTimeMillis, (now) => {
              for (const [one, millis] of AnswerToPause(answer)) hush(one, now + millis)
              return StatusToOutcome(answer.status)
            })
          ),
          Effect.catch(({ reason }) =>
            Effect.map(Clock.currentTimeMillis, (now) => {
              if (reason !== SentryReason.OFFLINE) return SignalOutcome.UNKNOWN
              for (const one of every) hush(one, now + Duration.toMillis(ReportLimit.OFFLINE))
              return SignalOutcome.OFFLINE
            })
          )
        )
      })

      return SignalRepository.of({
        id,
        isOpen,
        crash: (kept) => send(SignalKind.CRASH, (now) => CrashToEnvelope(kept, origin, now)),
        usage: (batch) =>
          Effect.flatMap(id, (own) => send(SignalKind.USAGE, (now) => UsageToEnvelope(batch, origin, now, own)))
      })
    })
  )
