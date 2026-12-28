import { Effect, Layer, type Duration } from "effect"

import { Sentry, SentryError, SentryReason, type SentryAnswer, type SentryLetter } from "./sentry.adapter"

export interface SentryMemory {
  readonly letter: Array<SentryLetter>
  /** What it answers from now on, or why it does not. "never" keeps everybody waiting. */
  answer: SentryAnswer | SentryReason | "never"
  /** What it answers to the next ones, before `answer`. */
  follow: Array<SentryMemory["answer"]>
  /** How long each answer takes. */
  delay: Duration.Input
  /** Requests that were given up. */
  given: number
}
export const SentryFine: SentryAnswer = { status: 200, limit: null, retry: null }
export const { OFFLINE: SentryOffline, SILENT: SentrySilent } = SentryReason
export const MakeSentryMemory = (): SentryMemory => ({ letter: [], answer: SentryFine, follow: [], delay: 0, given: 0 })

export const SentryMemoryFrom = (memory: SentryMemory) =>
  Layer.succeed(Sentry, {
    post: (letter) =>
      Effect.suspend(() => {
        memory.letter.push(letter)
        const answer = memory.follow.shift() ?? memory.answer
        if (answer === SentryReason.OFFLINE || answer === SentryReason.SILENT)
          return Effect.fail(new SentryError({ reason: answer, detail: "Test" }))
        return answer === "never" ? Effect.never : Effect.delay(Effect.succeed(answer), memory.delay)
      }).pipe(Effect.onInterrupt(() => Effect.sync(() => memory.given++)))
  })
