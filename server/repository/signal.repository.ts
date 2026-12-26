import { Clock, Context, Effect, Layer, Option } from "effect"
import { SecureRandom } from "effect/crypto"
import { Hex } from "effect/encoding"

import { Sentry } from "../adapter/sentry.adapter"
import type { Crash, ReportOrigin, ReportTarget, Usage } from "../entity/report.entity"
import { AnswerToPause, CrashToEnvelope, SignalKind, UsageToEnvelope, type SignalMoment } from "./signal.mapper"

/**
 * Tells sentry.io. Nothing here ever fails or tries again: a report that does not arrive is lost, and so is one that
 * comes while sentry.io wants to hear nothing.
 */
export interface SignalRepositoryInterface {
  readonly crash: (crash: Crash) => Effect.Effect<void>
  readonly usage: (usage: ReadonlyArray<Usage>) => Effect.Effect<void>
}

export class SignalRepository extends Context.Service<SignalRepository, SignalRepositoryInterface>()(
  "find3r/SignalRepository"
) {}

/** An event id has 128 bits. */
const idSize = 16

/** Without a target nothing is ever sent. */
export const SignalRepositoryFrom = (target: Option.Option<ReportTarget>, origin: ReportOrigin) =>
  Layer.effect(
    SignalRepository,
    Effect.gen(function* () {
      const sentry = yield* Sentry
      const random = yield* SecureRandom.SecureRandom
      /** Until when to be silent. */
      const quiet = new Map<SignalKind, number>()

      const send = Effect.fnUntraced(
        function* (kind: SignalKind, write: (moment: SignalMoment) => string) {
          const epoch = yield* Clock.currentTimeMillis
          if (Option.isNone(target) || epoch < (quiet.get(kind) ?? 0)) return
          const id = Hex.encode(yield* random.randomBytes(idSize))
          const { address, key } = target.value
          const answer = yield* sentry.post({ address, key, body: write({ epoch, id }) })
          const now = yield* Clock.currentTimeMillis
          for (const [one, millis] of AnswerToPause(answer)) {
            quiet.set(one, Math.max(now + millis, quiet.get(one) ?? 0))
          }
        },
        (sent) => Effect.ignore(sent)
      )

      return SignalRepository.of({
        crash: (crash) => send(SignalKind.CRASH, (moment) => CrashToEnvelope(crash, origin, moment)),
        usage: (usage) =>
          usage.length === 0 ? Effect.void : send(SignalKind.USAGE, (moment) => UsageToEnvelope(usage, origin, moment))
      })
    })
  )
