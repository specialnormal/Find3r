import { Effect, Layer } from "effect"

import { Sentry, SentryError, type SentryAnswer, type SentryLetter } from "./sentry.adapter"

export interface SentryMemory {
  readonly letter: Array<SentryLetter>
  /** What it answers from now on. Null is no answer, and "never" keeps everybody waiting. */
  answer: SentryAnswer | null | "never"
  /** Requests that were given up. */
  given: number
}
export const SentryFine: SentryAnswer = { status: 200, limit: null, retry: null }
export const MakeSentryMemory = (): SentryMemory => ({ letter: [], answer: SentryFine, given: 0 })

export const SentryMemoryFrom = (memory: SentryMemory) =>
  Layer.succeed(Sentry, {
    post: (letter) =>
      Effect.suspend(() => {
        memory.letter.push(letter)
        const { answer } = memory
        if (answer === null) return Effect.fail(new SentryError({ detail: "Unreachable" }))
        return answer === "never" ? Effect.never : Effect.succeed(answer)
      }).pipe(Effect.onInterrupt(() => Effect.sync(() => memory.given++)))
  })
